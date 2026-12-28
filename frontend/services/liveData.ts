/**
 * Runtime data source.
 *
 * The Europe / Novel / Critical / PDUFA tabs and the EMA-enrichment of the FDA
 * tab are driven by JSON snapshots that ship WITH the build as static files in
 * public/data/ (emitted by the `copy-data` build step) — they are no longer
 * inlined into the JS bundle, which keeps the first script payload small.
 *
 * Two tiers, applied in order:
 *   1. primeBundledData() — fetch the local shipped copies (same-origin /data/,
 *      part of dist/ and of the native app bundle), so the app always has data,
 *      even offline on first launch.
 *   2. refreshLiveData() — fetch the freshest published copies from the live
 *      site and swap them in. In the native (App Store) app the shipped files
 *      are frozen until a new build is reviewed, so this is what keeps native
 *      users current. Only DATA (JSON) is fetched here — never code — which
 *      keeps it within Apple's App Store guidelines.
 *
 * The published copies live at <REMOTE_BASE>/<file>, deployed with the PWA and
 * refreshed weekly by refresh-data.sh.
 */
import { __setEmaData } from './emaService';
import { sha256 } from './labelFiles';
import { __setNovelData } from './novelApprovals';
import { __setCriticalData } from './criticalMedicines';
import { __setPdufaData } from './pdufa';
import { __setFdaEmaData, __setCgtData, __setUsRecentData } from './fdaService';
import { __setDiseaseData } from './diseaseEntities';
import { __setBiomarkerData } from './biomarkers';
import { __setCdxData } from './companionDx';
import { __setAnnouncementsData } from './announcements';
import { __setLabelQueue } from './labelQueue';
import { __setEuExtensions } from './euExtensions';
import { setFdaApplications } from './drugsAtFda';
import { setEuLabelIndex } from './euLabelSource';
import { setUsLabelProducts } from './usStatus';
import { restoreSymbols } from './symbolFont';
import { storeGet, storeSet } from './storage';

// Absolute URL so the native app (a different origin) reaches the live data.
// GitHub Pages serves these with `Access-Control-Allow-Origin: *`.
const REMOTE_BASE = 'https://bg48-sa.github.io/pharmatrack/data/';
// Shipped copies: same-origin static files (dist/data/, in the native bundle).
const LOCAL_BASE = `${import.meta.env.BASE_URL}data/`;
const TIMEOUT_MS = 5000;

// The service worker answers from its saved copies while the network is down or the
// server refuses (429 / 5xx), and marks those answers (public/sw.js). They are not
// downloads: such a file may belong to an older release than its neighbours.
const isSavedCopy = (res: Response): boolean => res.headers.get('X-DrugRadar-Cache') === 'fallback';

const localText = async (file: string): Promise<{ text: string; saved: boolean } | null> => {
  try {
    const res = await fetch(LOCAL_BASE + file);
    if (res.ok) return { text: await res.text(), saved: isSavedCopy(res) };
  } catch {
    /* shipped snapshot missing — see primeBundledData */
  }
  return null;
};

// Number of snapshots that came from the network (not a cache) in the current
// refresh — only those may move the 'last refresh' timestamp.
let freshHits = 0;

// --- Data freshness status (for the Alerts panel's offline indicator) ---
const LAST_REFRESH_KEY = 'dr_last_refresh';
let lastRefreshISO: string | null = null;

/** ISO timestamp of the last refresh that updated at least one snapshot. */
export const getLastRefresh = (): string | null => lastRefreshISO;

// Load any persisted timestamp up front so the UI can show it before/without a
// fresh refresh (e.g. when launched offline).
storeGet(LAST_REFRESH_KEY).then((v) => {
  if (v && !lastRefreshISO) lastRefreshISO = v;
});

let done = false;
/** True once a refresh attempt has completed (whether or not anything updated). */
export const liveDataAttempted = (): boolean => done;

// One entry per snapshot: file name + the setter(s) that apply it.
const SNAPSHOTS: Array<[string, (d: any) => void]> = [
  ['ema-medicines.json', (d) => { __setEmaData(d); __setFdaEmaData(d); }],
  ['novel-approvals.json', __setNovelData],
  ['critical-medicines.json', __setCriticalData],
  ['pdufa.json', __setPdufaData],
  ['cgt-products.json', __setCgtData],
  ['disease-entities.json', __setDiseaseData],
  ['biomarkers.json', __setBiomarkerData],
  ['fda-cdx.json', __setCdxData],
  ['announcements.json', __setAnnouncementsData],
  ['us-recent.json', __setUsRecentData],
  ['pending-labels.json', __setLabelQueue],
  ['eu-extensions.json', __setEuExtensions],
];

let primed: Promise<number> | null = null;
// Manifest of the shipped set, when its hashes prove that the files are one release.
let shippedManifest: any | null = null;

/**
 * Load the snapshots shipped with the build (public/data/) into the services.
 * Single-flight: safe to call from several places; the work runs once. Resolves
 * to the number of snapshots applied. Never throws.
 *
 * All or nothing: when a file is missing, or some came from the service worker's
 * saved copies, the last verified release is used instead; without one, saved
 * copies are applied only if one manifest names the hash of every file. Otherwise
 * nothing is applied and the tabs say "unavailable" — an empty or mixed list would
 * read as a regulatory statement.
 */
export const primeBundledData = (): Promise<number> => (primed ??= (async () => {
  const got = await Promise.all(SNAPSHOTS.map(([file]) => localText(file)));
  const texts: Record<string, string> = {};
  SNAPSHOTS.forEach(([file], i) => { const g = got[i]; if (g) texts[file] = g.text; });
  const complete = got.every(Boolean);
  const manifest = complete ? await localText('release.json') : null;
  if (manifest && (await matchesManifest(texts, manifest.text))) shippedManifest = JSON.parse(manifest.text);
  if (complete && !got.some((g) => g!.saved)) return applyTexts(texts);
  const stored = await applyStoredRelease();
  return stored || !shippedManifest ? stored : applyTexts(texts);
})().catch(() => 0));

/**
 * Fetch all snapshots in parallel from the live site and apply each one that
 * succeeds. Resolves to the number of snapshots that were applied — fresh from
 * the network, or (offline) the last verified release from the cache (0 =
 * everything kept the shipped copy). Never throws.
 */
// sha256 lives in labelFiles.ts (no app imports there, so services that load label
// files do not pull this module — and through it fdaService — into an import cycle).
export { sha256, loadLabelFile } from './labelFiles';

// The last COMPLETE, hash-verified release is kept in its own cache so that a
// failed or partial download never degrades the app to a mixed set: the app
// either moves to the new release as a whole or stays on the last verified one.
const RELEASE_CACHE = 'dr-verified-release';
const RELEASE_KEY = 'dr_release';
let releaseInfo: { id: string; generated: string } | null = null;
/** Identity of the data release currently applied (id + ISO timestamp), if known. */
export const getReleaseInfo = (): { id: string; generated: string } | null => releaseInfo;
storeGet(RELEASE_KEY).then((v) => { if (v && !releaseInfo) { try { releaseInfo = JSON.parse(v); } catch { /* ignore */ } } });

// The full manifest of that release (it also names the hash of each label
// index, which in turn names the hash of every label file — see loadLabelIndex).
const MANIFEST_KEY = 'dr_release_manifest';
let releaseManifest: any | null = null;
export const getReleaseManifest = (): any | null => releaseManifest;
storeGet(MANIFEST_KEY).then((v) => { if (v && !releaseManifest) { try { releaseManifest = JSON.parse(v); } catch { /* ignore */ } } });

/**
 * How current the DATA inside the applied release is — per upstream source, as
 * measured by the pipeline's source-freshness watchdog (release.json →
 * freshness, written by scripts/source-freshness.py). The dates are the
 * SOURCES' own watermarks (EMA's report date, openFDA's dataset date), not the
 * day the pipeline ran — so the UI can say "EU data through 6 Oct" instead of
 * an "updated today" that only means the job ran today. Null when the applied
 * release predates the watchdog.
 */
export interface DataFreshness {
  /** OK = every source within its cadence; STALE = at least one source is behind. */
  status: 'OK' | 'STALE' | 'FAILED';
  checkedAt?: string;
  currentThrough: {
    euCatalogue?: string | null;
    euLabels?: string | null;
    usApprovals?: string | null;
    usApprovalsAnnounced?: string | null;
    /** Newest ORIGINAL approval Drugs@FDA holds — can trail the dataset date (openFDA refreshed ≠ openFDA current). */
    usApprovalsNewest?: string | null;
    usLabels?: string | null;
    pipelineRun?: string | null;
  };
  sources?: Record<string, {
    status: 'OK' | 'STALE' | 'FAILED';
    sourceUpdatedAt?: string | null;
    lag?: { behindDays: number; reference: string };
    /** Manual rosters: approvals found on mirrors (Drugs@FDA, press releases) that the snapshot lacks. */
    missing?: number;
    newestMissing?: string | null;
    /** The same gaps by name (releases since 16 Dec 2026). */
    missingItems?: Array<{ name: string; date?: string | null; id?: string; via?: string; reason?: string }>;
    /** Why completeness could not be checked in this release — "not verified" is not "no gaps". */
    unverified?: string;
  }>;
}
export const getDataFreshness = (): DataFreshness | null => {
  const f = releaseManifest?.freshness;
  return f && f.currentThrough ? (f as DataFreshness) : null;
};

const fmtDay = (iso?: string | null, year = true): string | null => {
  if (!iso) return null;
  const d = new Date(iso.slice(0, 10));
  return isNaN(d.getTime()) ? null : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) });
};

/**
 * The three US dates kept apart (8.12.2026 review: "US approvals through 7 Dec"
 * read as "complete to 7 Dec" while the newest approval openFDA held was 24 Nov):
 *   refreshed  openFDA's dataset date — when FDA last published the dataset
 *   newest     the newest ORIGINAL approval inside it (upstream lag shows here)
 *   announced  the newest approval FDA / press announced (announcements feed)
 * newest < announced = FDA's database is behind its own announcements (upstream
 * delay); refreshed old = our ingestion stalled. Null without a freshness block.
 */
export const usFreshness = (): { refreshed: string | null; newest: string | null; announced: string | null; lagDays: number | null } | null => {
  const f = getDataFreshness();
  if (!f) return null;
  const ct = f.currentThrough;
  const newestRaw = ct.usApprovalsNewest || (releaseManifest?.counts?.usRecentNewest ? String(releaseManifest.counts.usRecentNewest).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : null);
  const ann = ct.usApprovalsAnnounced || null;
  const lagDays = newestRaw && ann && ann > newestRaw ? Math.round((Date.parse(ann) - Date.parse(newestRaw)) / 864e5) : null;
  return { refreshed: ct.usApprovals || null, newest: newestRaw, announced: ann, lagDays };
};

/** "US: openFDA data of 7 Dec 2026 · newest approval in it 24 Nov · FDA announcements through 4 Dec" */
export const describeUsFreshness = (): string | null => {
  const u = usFreshness();
  if (!u || !u.refreshed) return null;
  const parts = [`US: openFDA data of ${fmtDay(u.refreshed)}`];
  if (u.newest) parts.push(`newest approval in it ${fmtDay(u.newest, false)}`);
  if (u.announced) parts.push(`FDA announcements through ${fmtDay(u.announced, false)}`);
  return parts.join(' · ');
};

/** "EU data through 6 Oct 2026 · US: openFDA data of … · newest approval in it … · FDA announcements through …" — or null when the release carries no freshness block. */
export const describeDataFreshness = (): string | null => {
  const f = getDataFreshness();
  if (!f) return null;
  const parts: string[] = [];
  const eu = fmtDay(f.currentThrough.euCatalogue);
  if (eu) parts.push(`EU data through ${eu}`);
  const us = describeUsFreshness();
  if (us) parts.push(us);
  return parts.length ? parts.join(' · ') : null;
};

/** The weekly EU label check, from the label index: what it could not re-check
 *  against EMA (rate limit / time budget) and which downloads failed (old
 *  extract kept). Those labels are not wrong — they were not re-verified. */
export interface EuLabelCheck {
  /** Day of the last weekly label run. */
  generated?: string;
  /** Slugs not re-checked against EMA in that run. */
  unchecked: string[];
  /** Slugs EMA's document list names as unchanged, whose additional direct check EMA refused. */
  listOnly: string[];
  /** Slugs EMA changed whose new version failed to download (previous extract still shown). */
  downloadFailed: string[];
}
let euLabelCheck: EuLabelCheck | null = null;
export const getEuLabelCheck = (): EuLabelCheck | null => euLabelCheck;

export interface LabelIndex {
  drugs: Record<string, { brand?: string; inn?: string; sha?: string; match?: 'brand' | 'substance'; usGeneric?: string | null; app?: string }>;
  generated?: string;
  /** Id of the data release that published this index. */
  release?: string;
  /** true = hash matches the applied release's manifest; false = it does not (a different deploy); null = no manifest to check against. */
  verified: boolean | null;
}

/**
 * Load a label index (which medicines have an extracted SmPC / US label, with
 * the SHA-256 of each file) and bind it to the applied data release: when the
 * release manifest names the index hash, a copy that does not match is fetched
 * once more straight from the live site for that release id. Verification never
 * hides labels — a mismatch is reported, not fatal.
 */
export const loadLabelIndex = async (corpus: 'smpc' | 'uspi'): Promise<LabelIndex | null> => {
  const file = `${corpus}-index.json`;
  const expected: string | undefined = releaseManifest?.labels?.[corpus]?.sha256;
  const get = async (url: string): Promise<string | null> => {
    try { const r = await fetch(url, { cache: 'no-cache' }); return r.ok ? await r.text() : null; } catch { return null; }
  };
  let text = await get(`${import.meta.env.BASE_URL}data/${file}`);
  let verified: boolean | null = null;
  if (expected) {
    verified = !!text && (await sha256(text)) === expected;
    if (!verified) {
      const again = await get(`${REMOTE_BASE}${file}?r=${encodeURIComponent(releaseManifest?.id || '')}`);
      if (again && (await sha256(again)) === expected) { text = again; verified = true; }
    }
  }
  if (!text) return null;
  try {
    const idx = JSON.parse(text);
    if (!idx?.drugs) return null;
    if (corpus === 'smpc') {
      setEuLabelIndex(idx.drugs, idx.release);
      euLabelCheck = {
        generated: idx.generated,
        unchecked: Array.isArray(idx.unchecked) ? idx.unchecked : [],
        listOnly: Array.isArray(idx.listOnly) ? idx.listOnly : [],
        downloadFailed: Array.isArray(idx.downloadFailed) ? idx.downloadFailed : [],
      };
    }
    if (corpus === 'uspi') {
      setUsLabelProducts(idx.drugs);
      setFdaApplications('labels', Object.values(idx.drugs as LabelIndex['drugs']).map((d) => [d.brand, d.app]));
    }
    return { drugs: idx.drugs, generated: idx.generated, release: idx.release, verified };
  } catch { return null; }
};

const fetchText = async (file: string): Promise<string | null> => {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    const res = await fetch(REMOTE_BASE + file, { signal: ctrl.signal, cache: 'no-cache' });
    clearTimeout(timer);
    if (!res.ok || isSavedCopy(res)) return null;
    const text = await res.text();
    freshHits++;
    return text;
  } catch { return null; }
};

// Download manifest + every snapshot from the network and verify the set.
const fetchVerifiedRelease = async (): Promise<{ manifest: any; texts: Record<string, string> } | null> => {
  const manifestText = await fetchText('release.json');
  if (!manifestText) return null;
  let manifest: { id?: string; generated?: string; files?: Record<string, string> };
  try { manifest = JSON.parse(manifestText); } catch { return null; }
  const want = manifest.files || {};
  const list = await Promise.all(SNAPSHOTS.map(([file]) => fetchText(file)));
  const texts: Record<string, string> = {};
  for (let i = 0; i < SNAPSHOTS.length; i++) {
    const file = SNAPSHOTS[i][0];
    const text = list[i];
    if (!text || !want[file] || (await sha256(text)) !== want[file]) {
      if (import.meta.env.DEV) console.warn(`[liveData] release rejected: ${file} missing or hash mismatch`);
      return null;
    }
    texts[file] = text;
  }
  texts['release.json'] = manifestText;
  return { manifest, texts };
};

const storeVerifiedRelease = async (texts: Record<string, string>): Promise<void> => {
  try {
    const cache = await caches.open(RELEASE_CACHE);
    await Promise.all(Object.entries(texts).map(([file, text]) =>
      cache.put(REMOTE_BASE + file, new Response(text, { headers: { 'Content-Type': 'application/json' } }))));
  } catch { /* Cache Storage unavailable (private mode) — the release still applies for this session */ }
};

const loadStoredRelease = async (): Promise<Record<string, string> | null> => {
  try {
    const cache = await caches.open(RELEASE_CACHE);
    const texts: Record<string, string> = {};
    for (const [file] of SNAPSHOTS) {
      const res = await cache.match(REMOTE_BASE + file);
      if (!res) return null;
      texts[file] = await res.text();
    }
    // The manifest that belongs to this set (stored with it since the release
    // cache exists) — so release id and freshness dates match the data shown.
    const man = await cache.match(REMOTE_BASE + 'release.json');
    if (man) texts['release.json'] = await man.text();
    // An update interrupted half-way leaves files of two releases: that is no release.
    return man && (await matchesManifest(texts, texts['release.json'])) ? texts : null;
  } catch { return null; }
};

const applyTexts = (texts: Record<string, string>): number => {
  const parsed: Record<string, any> = {};
  for (const [file] of SNAPSHOTS) {
    try { parsed[file] = restoreSymbols(JSON.parse(texts[file])); } catch { return 0; } // never apply a half-parsed set
  }
  SNAPSHOTS.forEach(([file, apply]) => apply(parsed[file]));
  return SNAPSHOTS.length;
};

/** Every snapshot in `texts` has the hash this manifest names — they are one release. */
const matchesManifest = async (texts: Record<string, string>, manifestText: string): Promise<boolean> => {
  try {
    const want = JSON.parse(manifestText).files || {};
    for (const [file] of SNAPSHOTS) if (!want[file] || (await sha256(texts[file])) !== want[file]) return false;
    return true;
  } catch { return false; }
};

/** Apply the last verified release from the release cache, with its own identity and
 *  dates — unless the shipped set is the newer one (a new build whose first live
 *  refresh failed). Resolves to the number of snapshots applied. */
const applyStoredRelease = async (): Promise<number> => {
  const stored = await loadStoredRelease();
  const manifest = stored ? JSON.parse(stored['release.json']) : null;
  const useStored = !!manifest && String(manifest.id || '') > String(shippedManifest?.id || '');
  const updated = useStored ? applyTexts(stored!) : 0;
  const shown = updated ? manifest : shippedManifest;
  if (shown) {
    releaseInfo = { id: String(shown.id || ''), generated: String(shown.generated || '') };
    releaseManifest = shown;
  }
  return updated;
};

let liveFailed = false;
/** The last refresh could not load the live release: the app shows saved or shipped data. */
export const liveRefreshFailed = (): boolean => liveFailed;

export const refreshLiveData = async (): Promise<number> => {
  // The shipped copies must be in place first, so a slow local read can never
  // overwrite a fresher live snapshot afterwards.
  await primeBundledData();
  freshHits = 0;
  let updated = 0;
  const release = await fetchVerifiedRelease();
  liveFailed = !release;
  if (release) {
    updated = applyTexts(release.texts);
    if (updated) {
      releaseInfo = { id: String(release.manifest.id || ''), generated: String(release.manifest.generated || '') };
      storeSet(RELEASE_KEY, JSON.stringify(releaseInfo));
      releaseManifest = release.manifest;
      storeSet(MANIFEST_KEY, JSON.stringify(release.manifest));
      storeVerifiedRelease(release.texts);
    }
  } else {
    // Network unavailable or the published set failed verification: stay on the
    // last complete verified release (from the release cache), otherwise on the
    // shipped snapshots. No file is ever applied on its own.
    // The cached release is applied AND reported (updated > 0), so every view
    // recomputes over it — but freshHits stays 0: it does not move the "last
    // synced" time and is never presented as a fresh download.
    updated = await applyStoredRelease();
    freshHits = 0;
  }
  done = true;
  // A force-cache fallback (offline) must not pose as a fresh sync.
  if (updated > 0 && freshHits > 0) {
    lastRefreshISO = new Date().toISOString();
    storeSet(LAST_REFRESH_KEY, lastRefreshISO);
  }
  if (import.meta.env.DEV) {
    console.log(`[liveData] refreshed ${updated}/${SNAPSHOTS.length} snapshots from ${REMOTE_BASE}`);
  }
  return updated;
};
