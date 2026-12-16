// Publish the bundled snapshot JSON as fetchable static files.
//
// The services import these JSON files directly (baked into the JS bundle as an
// offline fallback). This step ALSO copies them into public/data/ so Vite emits
// them as plain files at /data/<file>, letting the app fetch the freshest copy
// at runtime (see services/liveData.ts) — the key to keeping the native App
// Store build current without a resubmission.
//
// Runs as part of `npm run build` (see package.json), so web and iOS builds and
// deploy-pages.sh all stay in sync.
import { mkdirSync, copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readLedger, readCorpus, coverage } from './label-fingerprints.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outDir = join(root, 'public', 'data');

const FILES = [
  'ema-medicines.json',
  'novel-approvals.json',
  'pdufa.json',
  'critical-medicines.json',
  'cgt-products.json',
  'disease-entities.json',
  'biomarkers.json',
  'fda-cdx.json',
  'announcements.json',
  'us-recent.json',
  'eu-extensions.json',    // new uses before the label changes (scripts/build-eu-extensions.py)
  'pending-labels.json',   // approval → label reconciliation queue (scripts/label-reconciliation.py)
];

mkdirSync(outDir, { recursive: true });
for (const f of FILES) copyFileSync(join(root, f), join(outDir, f));
console.log(`[copy-data] published ${FILES.length} snapshots to public/data/`);

// Full-text label corpora (EU SmPC + US USPI): per-drug JSON + a manifest
// GENERATED from the files actually present, so a manifest can never claim a
// drug the bundle lacks (or miss one) even if an extractor was interrupted.
// Every per-drug file is hashed into the index, and the index carries the
// release id; release.json in turn carries the index hash. The app verifies
// that chain when it loads a label (services/liveData.ts, LabelComparePanel),
// so a label shown next to release X is provably the file release X shipped.
const publishLabels = (srcDir, outSub, indexName, releaseId) => {
  const src = join(root, srcDir);
  if (!existsSync(src)) return undefined;
  const out = join(outDir, outSub);
  mkdirSync(out, { recursive: true });
  const files = readdirSync(src).filter((f) => f.endsWith('.json'));
  const drugs = {};
  for (const f of files) {
    const buf = readFileSync(join(src, f));
    writeFileSync(join(out, f), buf);
    try {
      const d = JSON.parse(buf.toString('utf8'));
      drugs[d.slug] = { brand: d.brand, inn: d.inn, sha: createHash('sha256').update(buf).digest('hex'), ...(d.usApplication && d.match === 'brand' ? { app: d.usApplication } : {}), ...(d.match ? { match: d.match, usGeneric: d.usGeneric || null } : {}) };
    } catch { /* skip */ }
  }
  const idxFile = join(root, indexName);
  const srcIdx = existsSync(idxFile) ? JSON.parse(readFileSync(idxFile, 'utf8')) : {};
  const stamp = srcIdx.generated || 'dev';
  // What the last weekly run could NOT re-verify (EMA rate limit / time budget)
  // and which changed labels failed to download (previous extract kept) — the
  // app names those labels as "not re-checked" instead of implying all are current.
  const known = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && drugs[x]) : []);
  const downloadFailed = known(srcIdx.downloadFailed);
  // A refused rotating cross-check is not an unverified label: EMA's document list
  // of that run names it as unchanged (uncheckedWhy.origin 'sample'). Only the
  // others were really not compared with anything.
  const viaList = (x) => srcIdx.uncheckedWhy?.[x]?.origin === 'sample' && srcIdx.uncheckedWhy[x].code !== 'nolist' && !!srcIdx.emaList;
  const unchecked = known(srcIdx.unchecked).filter((x) => !viaList(x)), listOnly = known(srcIdx.unchecked).filter(viaList);
  const indexText = JSON.stringify({ generated: stamp, release: releaseId, count: files.length,
    ...(unchecked.length ? { unchecked } : {}), ...(listOnly.length ? { listOnly } : {}), ...(downloadFailed.length ? { downloadFailed } : {}), drugs });
  writeFileSync(join(outDir, indexName), indexText);
  console.log(`[copy-data] published ${files.length} ${outSub.toUpperCase()} files + manifest`);
  const matches = {};
  for (const d of Object.values(drugs)) if (d.match) matches[d.match] = (matches[d.match] || 0) + 1;
  return { generated: stamp, count: files.length, sha256: createHash('sha256').update(indexText).digest('hex'), ...(Object.keys(matches).length ? { matches } : {}) };
};
const generated = new Date().toISOString();
const releaseId = generated.slice(0, 19).replace(/[-:T]/g, '');
const smpc = publishLabels('smpc-data', 'smpc', 'smpc-index.json', releaseId);
const uspi = publishLabels('uspi-data', 'uspi', 'uspi-index.json', releaseId);
// Source fingerprints (scripts/label-fingerprints.mjs): the ledger is published next
// to the corpora — validate-release.py compares the next candidate with what is live —
// and release.json says how many labels the parser-drift gate (G7) can actually judge.
if (existsSync(join(root, 'label-fingerprints.json'))) copyFileSync(join(root, 'label-fingerprints.json'), join(outDir, 'label-fingerprints.json'));
{
  const ledger = readLedger();
  for (const [key, stats] of [['smpc', smpc], ['uspi', uspi]]) {
    if (!stats) continue;
    const c = coverage(key, readCorpus(key), ledger[key]);
    stats.fingerprints = { own: c.own, ledger: c.ledger, without: c.none.length };
  }
}

// Release manifest: the runtime snapshots (FILES) are only ever applied TOGETHER
// (services/liveData.ts checks every file's hash against this list), so a half-
// updated set — new regulatory catalogue beside an old biomarker list — can not
// be assembled from mixed CDN caches or partial downloads. The rest of the
// manifest is provenance: which pipeline commit built it, from which raw
// inputs (hashes written by scripts/build-ema-data.py), with which counts —
// so any published release can be traced back to its sources.
{
  const files = {};
  for (const f of FILES) files[f] = createHash('sha256').update(readFileSync(join(outDir, f))).digest('hex');
  const readJson = (f) => { try { return JSON.parse(readFileSync(join(root, f), 'utf8')); } catch { return null; } };
  const ema = readJson('ema-medicines.json') || {};
  const cgt = readJson('cgt-products.json') || {};
  const bm = readJson('biomarkers.json') || {};
  const cdx = readJson('fda-cdx.json') || {};
  const usRecent = readJson('us-recent.json') || {};
  const queue = readJson('pending-labels.json') || {};
  // The source ledger is written by build-ema-data.py, i.e. by the CI refresh.
  // A local build (native App Store archive) may hold an older ledger than the
  // catalogue it bundles — provenance that names the wrong run is worse than
  // none, so it is only included when it describes this catalogue.
  let sources = existsSync(join(root, 'scripts', '.sources.json')) ? readJson('scripts/.sources.json') : undefined;
  if (sources && ema.generated && sources.emaReportGenerated && sources.emaReportGenerated !== ema.generated) {
    console.log(`[copy-data] scripts/.sources.json describes the EMA report of ${sources.emaReportGenerated}, the catalogue is ${ema.generated} — provenance omitted from release.json`);
    sources = undefined;
  }
  // Source-freshness report (scripts/source-freshness.py, run by the CI
  // refresh before the gates): how old the DATA inside each upstream source is.
  // Same guard as the ledger — a report that describes another catalogue would
  // put the wrong "current through" dates on this release, so it is omitted
  // unless its EU catalogue date is this catalogue's. The app reads
  // release.json → freshness.currentThrough instead of saying "updated today".
  let freshness = readJson('freshness.json');
  if (freshness && ema.generated && freshness.currentThrough?.euCatalogue !== ema.generated) {
    console.log(`[copy-data] freshness.json describes the EU catalogue of ${freshness.currentThrough?.euCatalogue}, the catalogue is ${ema.generated} — freshness omitted from release.json`);
    freshness = null;
  }
  if (freshness) {
    copyFileSync(join(root, 'freshness.json'), join(outDir, 'freshness.json'));
    const fsources = {};
    // `missing` (manual FDA rosters): how many approvals the watchdog found on
    // reachable mirrors that the snapshot lacks — the app says so on that tab
    // instead of presenting the snapshot's newest date as current.
    const missingOf = (s) => {
      if (!Array.isArray(s.missing) || !s.missing.length) return {};
      const newest = s.missing.map((m) => m?.date).filter(Boolean).sort().pop() || null;
      // Named, so the reader can find the approval although the list lacks it.
      const missingItems = s.missing.slice(0, 12).map((m) => ({ name: m.name || m.device || m.num, date: m.date || null,
        ...(m.id || m.num ? { id: m.id || m.num } : {}), ...(m.via ? { via: m.via } : {}), ...(m.reason ? { reason: m.reason } : {}) }));
      return { missing: s.missing.length, newestMissing: newest, missingItems };
    };
    for (const [k, s] of Object.entries(freshness.sources || {})) fsources[k] = { status: s.status, sourceUpdatedAt: s.sourceUpdatedAt ?? null, ...(s.lag ? { lag: s.lag } : {}), ...missingOf(s), ...(s.unverified ? { unverified: s.unverified } : {}) };
    freshness = { checkedAt: freshness.checkedAt, status: freshness.status, currentThrough: freshness.currentThrough, sources: fsources };
  }
  let commit = process.env.GITHUB_SHA;
  if (!commit) { try { commit = execSync('git rev-parse HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { commit = undefined; } }
  const manifest = {
    id: releaseId,
    generated,
    commit,
    files,
    counts: {
      emaAuthorised: (ema.authorised || []).length, emaPending: (ema.pipeline || []).length, emaWithdrawn: (ema.gone || []).length,
      emaReportDate: ema.generated, cgtProducts: Object.keys(cgt).length, biomarkers: (bm.biomarkers || []).length,
      cdxAuthorisations: cdx.total, cdxListDate: cdx.listDate,
      usRecentApprovals: (usRecent.items || []).length, usRecentNewest: usRecent.items?.[0]?.orig,
      // approval → label hand-overs still open / verified (scripts/label-reconciliation.py)
      ...(queue.summary ? { labelQueue: { generated: queue.generated, tracked: queue.summary.total, unresolved: queue.summary.unresolved, verified: queue.summary.byStatus?.LABEL_VERIFIED, alerts: queue.summary.alerts } } : {}),
    },
    labels: { smpc, uspi },
    ...(sources ? { sources } : {}),
    // US side: the openFDA Drugs@FDA download behind the recent-approvals list
    // (its own ledger, so it is present even when the EMA ledger is omitted).
    ...(usRecent.source ? { sourcesFda: { drugsfda: { ...usRecent.source, generated: usRecent.generated } } } : {}),
    // Freshness of every upstream source + the "data current through" dates
    // the app shows (OK / STALE / FAILED per source — see source-freshness.py).
    ...(freshness ? { freshness } : {}),
  };
  writeFileSync(join(outDir, 'release.json'), JSON.stringify(manifest));
  console.log(`[copy-data] release manifest for ${FILES.length} snapshots (commit ${(commit || 'unknown').slice(0, 7)}${sources ? ', with source hashes' : ''}${freshness ? `, freshness ${freshness.status}` : ''})`);
}
