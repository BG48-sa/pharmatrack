import React, { useState, useEffect, useMemo, useRef } from 'react';
import { noteUse } from './services/appReview';
import { fetchRecentDrugApprovals, searchDrugDatabase } from './services/fdaService';
import { findDiseaseMatches, buildDiseaseComparison, DiseaseEntity, DiseaseMatch } from './services/diseaseEntities';
import DiseaseClassCard from './components/DiseaseClassCard';
import { buildBiomarkerComparison, Biomarker } from './services/biomarkers';
import { getUpcomingPdufa } from './services/pdufa';
import { primeBundledData, refreshLiveData, getLastRefresh, getReleaseInfo, getReleaseManifest, loadLabelIndex, describeDataFreshness, getEuLabelCheck, liveRefreshFailed } from './services/liveData';
import { searchTrials, TrialRegion, lastTrialTotal } from './services/clinicalTrials';
import { DrugDataResponse, Trial, DrugDetailData } from './types';
import DrugList from './components/DrugList';
import PdufaList from './components/PdufaList';
import { AnnouncementBanner, AnnouncementHint, UsFreshnessLine } from './components/AnnouncementList';
import TrialList from './components/TrialList';
import NovelList from './components/NovelList';
import EuropeView from './components/EuropeView';
import CriticalList from './components/CriticalList';
import BiomarkerList from './components/BiomarkerList';
import DeviceList from './components/DeviceList';
import DrugDetail, { DrugDetailContent } from './components/DrugDetail';
import AlertsPanel from './components/AlertsPanel';
import GlossaryModal from './components/GlossaryModal';
import LabelComparePanel, { LabelColumn } from './components/LabelComparePanel';
import DisclaimerGate from './components/DisclaimerGate';
import WelcomeGuide from './components/WelcomeGuide';
import ComparePanel from './components/ComparePanel';
import Loader from './components/Loader';
import SourceList from './components/SourceList';
import SearchBar from './components/SearchBar';
import InstallButton from './components/InstallButton';
import { getWatched, setWatched as persistWatched } from './services/watchlist';
import { setUsLabelIndex } from './services/usLabels';
import { syncIndicationAlerts } from './services/notifications';
import { consumeSpotlightOpen } from './services/spotlight';
import { recentApprovals, approvalToDetail, emaCatalogueLoaded } from './services/emaService';
import { drugKey } from './services/notes';
import { storeGet, storeSet } from './services/storage';
import { useMediaQuery } from './services/useMediaQuery';
import { Stethoscope, AlertCircle, RefreshCw, Database, FlaskConical, Sparkles, Globe2, ShieldPlus, Bell, BookOpen, GitCompare, Pill, X, FileText, ExternalLink, HelpCircle, ArrowLeft, Dna, Cpu, WifiOff } from 'lucide-react';

// EMA product slug behind a compared drug (only EU-tab medicines carry emaUrl).
const smpcSlug = (d: DrugDetailData): string => (d.emaUrl || '').split('/EPAR/')[1]?.trim() || '';

type View = 'europe' | 'novel' | 'approvals' | 'pipeline' | 'critical' | 'biomarker' | 'devices';

const LAST_VISIT_KEY = 'pt_last_visit';

// Bump GUIDE_VERSION to re-show the feature guide after a major release.
const GUIDE_KEY = 'dr_welcome_seen';
const GUIDE_VERSION = '2026-07-28';

export default function App() {
  const [view, setView] = useState<View>('europe');
  // On a phone the seven tabs do not fit: the strip scrolls sideways, and a tab chosen
  // at its edge (Devices, Critical) stayed half outside the screen — the active view had
  // no visible name. Bring the selected tab fully into the strip (the page itself is not moved).
  const tabStripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = tabStripRef.current;
    const tab = strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!strip || !tab) return;
    const left = tab.offsetLeft - strip.offsetLeft, right = left + tab.offsetWidth, pad = 28;
    if (left - pad < strip.scrollLeft) strip.scrollTo({ left: Math.max(0, left - pad), behavior: 'smooth' });
    else if (right + pad > strip.scrollLeft + strip.clientWidth) strip.scrollTo({ left: right + pad - strip.clientWidth, behavior: 'smooth' });
  }, [view]);

  // --- Europe (EMA) state (client-side filter over the bundled EMA snapshot) ---
  const [europeQuery, setEuropeQuery] = useState<string>('');
  // Timestamp of the user's previous visit, captured once before we overwrite it,
  // so the Europe tab can flag medicines authorised since they last looked.
  const [lastVisit] = useState<string | null>(() => {
    try {
      const prev = localStorage.getItem(LAST_VISIT_KEY);
      localStorage.setItem(LAST_VISIT_KEY, new Date().toISOString());
      return prev;
    } catch {
      return null;
    }
  });

  // --- Novel approvals state (client-side filter over a bundled FDA snapshot) ---
  const [novelQuery, setNovelQuery] = useState<string>('');

  // --- Critical medicines state (client-side filter over bundled EMA snapshot) ---
  const [criticalQuery, setCriticalQuery] = useState<string>('');

  // --- Biomarkers & companion diagnostics state (client-side filter, bundled) ---
  const [biomarkerQuery, setBiomarkerQuery] = useState<string>('');

  // --- US medical devices state (live openFDA queries inside DeviceList) ---
  const [deviceQuery, setDeviceQuery] = useState<string>('');

  // --- Drug detail sheet (opened from any Novel/Approvals card) ---
  const [detail, setDetail] = useState<DrugDetailData | null>(null);
  // A detail sheet read and closed is one real use (services/appReview.ts) — the
  // moment after closing is a natural pause, unlike the moment of opening.
  const detailWasOpen = useRef(false);
  useEffect(() => {
    if (detailWasOpen.current && !detail) void noteUse('detail');
    detailWasOpen.current = !!detail;
  }, [detail]);

  // --- Decision alerts: watched indications drive on-device reminders ---
  const [alertsOpen, setAlertsOpen] = useState<boolean>(false);

  // Feature guide: auto-shown on first install and again after each version
  // bump (it renders below the disclaimer gate, so accepting the disclaimer
  // reveals it), and reopenable any time from the header help button.
  const [guideOpen, setGuideOpen] = useState<boolean>(false);
  useEffect(() => {
    storeGet(GUIDE_KEY).then((v) => {
      if (v !== GUIDE_VERSION) setGuideOpen(true);
    });
  }, []);
  const closeGuide = () => {
    storeSet(GUIDE_KEY, GUIDE_VERSION);
    setGuideOpen(false);
  };
  const [watched, setWatched] = useState<string[]>([]);

  // --- Glossary (opened from the header or from a tapped badge) ---
  const [glossaryId, setGlossaryId] = useState<string | undefined>(undefined);
  const [glossaryOpen, setGlossaryOpen] = useState<boolean>(false);
  const openGlossary = (id?: string) => {
    setGlossaryId(id);
    setGlossaryOpen(true);
  };

  // --- Compare tray: up to two drugs, side-by-side ---
  const [compare, setCompare] = useState<DrugDetailData[]>([]);
  const [compareOpen, setCompareOpen] = useState<boolean>(false);
  // True while the tray holds a whole class seeded by "Compare all" (disease or
  // biomarker). Such a tray belongs to the query that produced it, so the next
  // search clears it; a hand-picked tray survives searches (cross-search compare).
  const compareAutoRef = useRef<boolean>(false);
  const clearCompare = () => {
    compareAutoRef.current = false;
    setCompare([]);
    setCompareOpen(false);
  };

  // --- Full-text label comparison (SmPC / USPI) ---
  const [smpcOpen, setSmpcOpen] = useState<boolean>(false);
  // Manifests of medicines with extracted EU SmPC / US label data (slug -> present).
  const [smpcIndex, setSmpcIndex] = useState<Record<string, unknown>>({});
  const [uspiIndex, setUspiIndex] = useState<Record<string, unknown>>({});
  // When each label corpus was extracted from EMA / openFDA (index `generated`
  // stamps) — shown in the label compare view so cached text is honest about age.
  const [corpusDates, setCorpusDates] = useState<{ eu?: string; us?: string }>({});
  // Whether each index matches the applied data release (null = not checked yet).
  const [indexVerified, setIndexVerified] = useState<{ eu?: boolean | null; us?: boolean | null }>({});
  // Loaded at startup (so label buttons appear at once) and again after the
  // live release has been applied, when the manifest can vouch for the index.
  const loadIndexes = () => {
    loadLabelIndex('smpc').then((idx) => {
      if (!idx) return;
      setSmpcIndex(idx.drugs);
      if (idx.generated && idx.generated !== 'dev') setCorpusDates((d) => ({ ...d, eu: idx.generated }));
      setIndexVerified((v) => ({ ...v, eu: idx.verified }));
    }).catch(() => {});
    loadLabelIndex('uspi').then((idx) => {
      if (!idx) return;
      setUspiIndex(idx.drugs);
      setUsLabelIndex(idx.drugs, getReleaseInfo()?.id);
      if (idx.generated && idx.generated !== 'dev') setCorpusDates((d) => ({ ...d, us: idx.generated }));
      setIndexVerified((v) => ({ ...v, us: idx.verified }));
    }).catch(() => {});
  };
  useEffect(loadIndexes, []);
  // What the label panel needs to prove a label file belongs to the applied release.
  const labelIntegrity = useMemo(() => ({
    expectedSha: (slug: string, source: 'eu' | 'us') => ((source === 'eu' ? smpcIndex : uspiIndex)[slug] as { sha?: string } | undefined)?.sha,
    releaseId: getReleaseInfo()?.id,
    releaseDate: getReleaseInfo()?.generated,
    indexVerified,
  }), [smpcIndex, uspiIndex, indexVerified]);
  const hasEuLabel = (s: string) => !!(s && smpcIndex[s]);
  const hasUsLabel = (s: string) => !!(s && uspiIndex[s]);
  const labelAvailable = (s: string, src: 'eu' | 'us') => (src === 'eu' ? hasEuLabel(s) : hasUsLabel(s));
  // Reverse index: active substance (INN) -> a bundled label slug, preferring a
  // slug that has BOTH an EU SmPC and a US label (so the EU/US toggle works).
  // Lets any drug be matched to its label by substance, regardless of which tab
  // it came from (US/Novel-tab drugs carry no EPAR URL to derive a slug from).
  const innToSlug = useMemo(() => {
    const idx: Record<string, string> = {};
    const consider = (slug: string, inn: unknown, both: boolean) => {
      const key = String(inn || '').toLowerCase().trim();
      if (key && (!idx[key] || both)) idx[key] = slug;
    };
    for (const [slug, info] of Object.entries(smpcIndex)) consider(slug, (info as { inn?: string }).inn, !!uspiIndex[slug]);
    for (const [slug, info] of Object.entries(uspiIndex)) if (!smpcIndex[slug]) consider(slug, (info as { inn?: string }).inn, false);
    return idx;
  }, [smpcIndex, uspiIndex]);
  // Best label slug for a drug: the EPAR-derived slug if it maps to a bundled
  // label, else matched by active substance (handles salts, e.g. "ponatinib
  // hydrochloride" → ponatinib).
  // Brand -> slug (EU brand from the SmPC index, US brand from the label index), so a
  // US-tab drug such as Rybelsus is not silently mapped to Ozempic's SmPC via the INN.
  const brandToSlug = useMemo(() => {
    const idx: Record<string, string> = {};
    const put = (b: unknown, slug: string) => { const k = String(b || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); if (k && !idx[k]) idx[k] = slug; };
    for (const [slug, info] of Object.entries(smpcIndex)) put((info as { brand?: string }).brand, slug);
    for (const [slug, info] of Object.entries(uspiIndex)) put((info as { brand?: string }).brand, slug);
    return idx;
  }, [smpcIndex, uspiIndex]);
  const labelSlug = (d: DrugDetailData): string => {
    const s = smpcSlug(d);
    if (s && (smpcIndex[s] || uspiIndex[s])) return s;
    const bn = (d.brandName || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (bn && brandToSlug[bn]) return brandToSlug[bn];
    const gn = (d.genericName || '').toLowerCase().trim();
    // Multi-word INNs ("insulin glargine") must match whole; only a salt-bearing
    // single substance ("ponatinib hydrochloride") may fall back to its first word.
    return innToSlug[gn] || (/\b(hydrochloride|mesylate|mesilate|sodium|potassium|acetate|sulfate|citrate|maleate|tartrate|phosphate|succinate|fumarate|besylate|hydrobromide)\b/.test(gn) ? innToSlug[gn.split(/[\s,]/)[0]] : '') || '';
  };
  // Button text for the EU/US comparison: says so when the US column will be a
  // different product of the same substance (used by both the modal and the side panel).
  const euUsButtonLabelFor = (d: DrugDetailData): string | undefined => {
    const m = euUsAvailable(d) ? usMatchFor(labelSlug(d)) : null;
    return m && m.match === 'substance' ? `Compare with US label of ${m.brand} (same substance)` : undefined;
  };
  // What the US column of the EU/US comparison will show for this medicine.
  const usMatchFor = (slug: string): { brand: string; match: 'brand' | 'substance' } | null => {
    const info = uspiIndex[slug] as { brand?: string; match?: 'brand' | 'substance' } | undefined;
    return info ? { brand: info.brand || '', match: info.match || 'brand' } : null;
  };
  // Full-label comparison of the two tray drugs — available once both resolve to
  // a bundled label in at least one jurisdiction (each column can then toggle EU/US).
  const compareSlugs = compare.map(labelSlug);
  const labelReady = compare.length === 2 && compareSlugs.every((s) => hasEuLabel(s) || hasUsLabel(s));
  const trayColumns: LabelColumn[] = compareSlugs.map((s) => ({ slug: s, source: hasEuLabel(s) ? 'eu' : 'us' }));
  // Same-molecule EU-vs-US comparison, opened from a medicine's detail.
  const [euUsSlug, setEuUsSlug] = useState<string | null>(null);
  const euUsAvailable = (d: DrugDetailData) => {
    const s = labelSlug(d);
    return !!(s && smpcIndex[s] && uspiIndex[s]);
  };
  // Full-text labels (SmPC / USPI) opened from the compare panel so truncated
  // indications can be read in full — ALL compared drugs side by side, one column
  // per drug (default EU where bundled, else US; each column toggles EU/US).
  const [labelViewCols, setLabelViewCols] = useState<LabelColumn[] | null>(null);
  const drugHasLabel = (d: DrugDetailData): boolean => {
    const s = labelSlug(d);
    return !!(s && (hasEuLabel(s) || hasUsLabel(s)));
  };
  const viewCompareLabels = () => {
    const cols: LabelColumn[] = [];
    for (const d of compare) {
      const s = labelSlug(d);
      if (!s) continue;
      if (hasEuLabel(s)) cols.push({ slug: s, source: 'eu' });
      else if (hasUsLabel(s)) cols.push({ slug: s, source: 'us' });
    }
    if (cols.length) setLabelViewCols(cols);
  };
  const compareLabelCount = compare.filter(drugHasLabel).length;
  // Up to 8 drugs compare side-by-side (a full drug class, e.g. CML's 6 TKIs).
  const MAX_COMPARE = 8;
  const inCompare = (d: DrugDetailData) => compare.some((x) => drugKey(x) === drugKey(d));
  const toggleCompare = (d: DrugDetailData) => {
    const k = drugKey(d);
    compareAutoRef.current = false;
    setCompare((prev) => {
      if (prev.some((x) => drugKey(x) === k)) return prev.filter((x) => drugKey(x) !== k);
      if (prev.length >= MAX_COMPARE) return [...prev.slice(1), d]; // drop the oldest
      return [...prev, d];
    });
  };
  const removeFromCompare = (k: string) =>
    setCompare((prev) => prev.filter((x) => drugKey(x) !== k));

  // --- Disease-entity comparison: type a disease (e.g. "CML"), compare its
  // whole drug class at once. The catalog match is enriched offline with EU
  // dates; opening the panel then fills the US (FDA) column live from openFDA.
  // (`diseaseMatch` is computed further down, once search state is in scope.) ---

  // Strictly fill the FDA date/indication for each catalogued drug from openFDA,
  // matching only on an exact brand or generic name so a fuzzy hit can never put
  // the wrong approval date on a drug. Failures (offline) keep the EU-only stub.
  // Runs at most 4 lookups at a time: an "all EU medicines" comparison can hold
  // 40+ drugs, and firing every openFDA search at once trips its rate limit.
  const enrichDiseaseFda = async (stubs: DrugDetailData[]): Promise<DrugDetailData[]> => {
    const enrichOne = async (s: DrugDetailData): Promise<DrugDetailData> => {
        try {
          const res = await searchDrugDatabase(s.brandName);
          const norm = (x?: string) => (x || '').toLowerCase().trim();
          // Prefer an exact BRAND match; only fall back to the generic when no
          // brand record exists. Several drugs share an INN with an older product
          // (alemtuzumab: Lemtrada[MS] vs Campath[B-CLL]; ofatumumab: Kesimpta[MS]
          // vs Arzerra[CLL]), so a generic-first match would stamp the wrong
          // approval date and indication onto the catalogued brand.
          const byBrand = res.drugs.find((p) => norm(p.brandName) === norm(s.brandName));
          let hit = byBrand || res.drugs.find((p) => norm(p.genericName) === norm(s.genericName));
          // The EU brand is often not the US one (Imnovid = Pomalyst, Nexpovio =
          // Xpovio, Caelyx = Doxil): look the substance up too.
          if (!hit && s.genericName && s.genericName !== '—') {
            const bySubstance = await searchDrugDatabase(s.genericName);
            // Only when the substance has exactly ONE US brand (as the offline
            // lookup does): a generic's "brand" is just the substance name, and
            // an old molecule's many products (dexamethasone: Ozurdex, Hemady…)
            // say nothing about this medicine.
            const branded = bySubstance.drugs.filter(
              (p) => norm(p.genericName) === norm(s.genericName) &&
                !norm(p.brandName).includes(norm(s.genericName)) &&
                /^\d/.test(p.fdaApprovalDate),
            );
            if (new Set(branded.map((p) => norm(p.brandName))).size === 1) {
              hit = branded.sort((a, b) => a.fdaApprovalDate.localeCompare(b.fdaApprovalDate))[0];
            }
          }
          if (!hit) return s;
          // A curated US date/indication (DiseaseDrug.fda/.ind) is authoritative
          // for drugs whose openFDA record is INN-conflated — never overwrite it.
          const curatedDate = /^\d/.test(s.approvalDate);
          const curatedInd = !!s.indication;
          const liveDate = /^\d/.test(hit.fdaApprovalDate);
          return {
            ...s,
            // A generic-only hit is ANOTHER product with the same molecule
            // (Lytenava vs Avastin): say so, as the offline lookup does, and
            // never borrow that product's indication.
            approvalDate: curatedDate || !liveDate
              ? s.approvalDate
              : byBrand
              ? hit.fdaApprovalDate
              : `Same substance in US (${hit.brandName}, ${hit.fdaApprovalDate})`,
            indication: curatedInd || !byBrand ? s.indication : hit.indication || s.indication,
            company: s.company === '—' ? hit.company || s.company : s.company,
          };
        } catch {
          return s; // offline / API error -> keep the offline stub
        }
    };
    const out: DrugDetailData[] = [...stubs];
    let next = 0;
    const worker = async () => {
      while (next < stubs.length) {
        const i = next++;
        out[i] = await enrichOne(stubs[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, stubs.length) }, worker));
    return out;
  };

  const handleCompareDisease = (e: DiseaseEntity) => {
    const stubs = buildDiseaseComparison(e);
    compareAutoRef.current = true;
    setCompare(stubs);
    setCompareOpen(true);
    // Progressive: render immediately from the offline stubs, then upgrade with
    // live FDA data as it arrives (keyed by brand+generic, so state updates align).
    enrichDiseaseFda(stubs).then((enriched) =>
      setCompare((prev) =>
        prev.length === enriched.length && prev.every((p, i) => drugKey(p) === drugKey(enriched[i]))
          ? enriched
          : prev,
      ),
    );
  };

  // Same progressive compare, seeded from a biomarker's EU-authorised drugs.
  const handleCompareBiomarker = (m: Biomarker) => {
    const stubs = buildBiomarkerComparison(m);
    compareAutoRef.current = true;
    setCompare(stubs);
    setCompareOpen(true);
    enrichDiseaseFda(stubs).then((enriched) =>
      setCompare((prev) =>
        prev.length === enriched.length && prev.every((p, i) => drugKey(p) === drugKey(enriched[i]))
          ? enriched
          : prev,
      ),
    );
  };

  // A new search (or clearing the box) drops a "Compare all" tray: the 15
  // myeloma drugs must not linger under an unrelated query like "carvicor".
  useEffect(() => {
    if (compareAutoRef.current) clearCompare();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [europeQuery, biomarkerQuery]);

  // iPad / wide-screen: show the detail in a persistent right pane instead of a
  // modal. 800px matches the `pad:` Tailwind breakpoint (iPad portrait = 820pt).
  const isWide = useMediaQuery('(min-width: 800px)');

  // Load the saved watchlist once, then schedule its reminders.
  useEffect(() => {
    getWatched().then((w) => {
      setWatched(w);
      syncIndicationAlerts(w);
    });
  }, []);

  // Spotlight deep link: the native side leaves the tapped drug's name in a
  // Preferences key (see services/spotlight.ts). Check it on mount (cold
  // launch) and whenever the app returns to the foreground (warm resume),
  // and open the matching EU medicine's detail sheet.
  useEffect(() => {
    const check = () =>
      consumeSpotlightOpen().then((name) => {
        if (!name) return;
        const hits = recentApprovals(name, 'all', 5);
        const m =
          hits.find((x) => x.n.toLowerCase() === name.toLowerCase()) || hits[0];
        if (m) setDetail(approvalToDetail(m));
      });
    check();
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      check();
      // Returning to the app after hours: pull fresh snapshots so reminders,
      // the widget and every tab reflect today's decisions.
      const last = getLastRefresh();
      const stale = !last || Date.now() - new Date(last).getTime() > 6 * 3600 * 1000;
      if (stale) refreshLiveData().then((updated) => { setLiveFailed(liveRefreshFailed()); checkForNewBuild(); if (updated > 0) setDataVersion((v) => v + 1); });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // Persist + reschedule whenever the user edits the watchlist.
  const updateWatched = (next: string[]) => {
    persistWatched(next).then((clean) => {
      setWatched(clean);
      syncIndicationAlerts(clean);
    });
  };

  // --- Approvals state ---
  const [defaultData, setDefaultData] = useState<DrugDataResponse | null>(null);
  const [searchData, setSearchData] = useState<DrugDataResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [searchLoading, setSearchLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [isSearchMode, setIsSearchMode] = useState<boolean>(false);
  const [currentQuery, setCurrentQuery] = useState<string>('');

  // --- Pipeline state ---
  const [trials, setTrials] = useState<Trial[]>([]);
  const [trialLoading, setTrialLoading] = useState<boolean>(false);
  const [trialError, setTrialError] = useState<string | null>(null);
  const [trialQuery, setTrialQuery] = useState<string>('');
  const [trialSearched, setTrialSearched] = useState<boolean>(false);
  const [trialAllPhases, setTrialAllPhases] = useState<boolean>(false);
  const [trialRegion, setTrialRegion] = useState<TrialRegion>('US');
  // true = the list shows completed/terminated studies instead of running ones.
  const [trialFinished, setTrialFinished] = useState<boolean>(false);
  // true = we switched to finished studies ourselves because none are running.
  const [trialFallback, setTrialFallback] = useState<boolean>(false);
  // When we jump into the Trials tab from a drug's detail sheet, remember that
  // drug so we can offer a one-tap way back instead of stranding the user.
  const [trialOrigin, setTrialOrigin] = useState<DrugDetailData | null>(null);

  // Bumped once the runtime data refresh lands, so views recompute over the
  // fresher snapshots (bundled data renders first; this swaps in live data).
  const [dataVersion, setDataVersion] = useState(0);
  // Whether the data snapshots have arrived: 'loading' until the shipped copy or
  // the live release is applied, 'unavailable' when both attempts brought
  // nothing. Views show this instead of a false "no results" (8.12.2026: a slow
  // reload showed "No authorised medicines · 0 of 0" before 1,577 appeared).
  const [dataState, setDataState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [dataAttempt, setDataAttempt] = useState(0);

  // A window kept open for days runs the build it was opened with. The release
  // manifest names the pipeline commit that published the data; when it differs
  // from this build's commit, a newer app is live — offer a reload (web only:
  // local and native builds carry no build commit and never prompt).
  const [updateAvailable, setUpdateAvailable] = useState<boolean>(false);
  const checkForNewBuild = () => {
    const build = import.meta.env.VITE_BUILD_COMMIT as string | undefined;
    const live = getReleaseManifest()?.commit as string | undefined;
    if (build && live && build !== live) setUpdateAvailable(true);
  };

  // Offline honesty: when the network is gone the app keeps working from cached
  // data, but must say so — and say how old that data is (see banner below).
  const [offline, setOffline] = useState<boolean>(
    typeof navigator !== 'undefined' && navigator.onLine === false
  );
  useEffect(() => {
    const goOnline = () => setOffline(false);
    const goOffline = () => setOffline(true);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  const pdufa = useMemo(() => getUpcomingPdufa(), [dataVersion]);

  // Switching top-level tabs should always land you at the top of the new view.
  // Without this, jumping from a drug (scrolled far down a list) into the Trials
  // tab left the page stranded mid-scroll with no obvious way back up.
  useEffect(() => {
    window.scrollTo(0, 0);
    // Drop the "back to drug" breadcrumb once we leave the Trials tab.
    if (view !== 'pipeline') setTrialOrigin(null);
  }, [view]);

  // When fresher EMA data lands, reschedule reminders — the pipeline may now
  // include new drugs in a watched indication.
  useEffect(() => {
    if (dataVersion > 0 && watched.length) syncIndicationAlerts(watched);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataVersion]);

  const loadDefaultData = async () => {
    setLoading(true);
    setError(null);
    try {
      setDefaultData(await fetchRecentDrugApprovals());
    } catch (err: any) {
      setError(err.message || 'An unexpected error occurred.');
    } finally {
      setLoading(false);
    }
  };

  // The snapshots ship as static files (public/data/), not inside the JS
  // bundle. Load the shipped copies first so every tab has data (and the FDA
  // fetch can enrich with EMA dates), then loadDefaultData.
  useEffect(() => {
    let cancelled = false;
    primeBundledData().then((applied) => {
      if (cancelled) return;
      if (applied > 0) { setDataVersion((v) => v + 1); setDataState('ready'); }
      loadDefaultData();
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Refused by the server while online (429 / 5xx) reads like offline: say so too.
  const [liveFailed, setLiveFailed] = useState<boolean>(false);
  // Pull the freshest published snapshots once at startup. Shipped data shows
  // immediately; if live data arrives, bump dataVersion so every tab recomputes
  // and re-enrich the FDA approvals with the fresher EMA dates.
  useEffect(() => {
    let cancelled = false;
    refreshLiveData().then((updated) => {
      if (cancelled) return;
      setLiveFailed(liveRefreshFailed());
      checkForNewBuild();
      if (updated === 0) {
        setDataState((st) => (st === 'ready' || emaCatalogueLoaded() ? 'ready' : 'unavailable'));
        return;
      }
      setDataState('ready');
      setDataVersion((v) => v + 1);
      loadIndexes(); // re-check the label indexes against the release just applied
      if (!isSearchMode) loadDefaultData();
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataAttempt]);

  // Monotonic request ids: a slow, superseded response must never overwrite
  // the result of a newer search (or of a clear).
  const drugReq = useRef(0);
  const trialReq = useRef(0);

  const handleDrugSearch = async (query: string) => {
    const id = ++drugReq.current;
    setSearchLoading(true);
    setIsSearchMode(true);
    setCurrentQuery(query);
    setError(null);
    try {
      const res = await searchDrugDatabase(query);
      if (id !== drugReq.current) return;
      setSearchData(res);
    } catch (err: any) {
      if (id !== drugReq.current) return;
      setError(err.message || 'Search failed.');
      setSearchData(null);
    } finally {
      if (id === drugReq.current) setSearchLoading(false);
    }
  };

  // `finished` undefined = running studies first; if there are none, fall back
  // to finished ones (a just-approved medicine has no running trial left).
  // `finished` true = the user asked for finished studies explicitly.
  const handleTrialSearch = async (
    query: string,
    allPhases = false,
    region: TrialRegion = trialRegion,
    finished?: boolean,
  ) => {
    setTrialLoading(true);
    setTrialSearched(true);
    setTrialQuery(query);
    setTrialAllPhases(allPhases);
    setTrialRegion(region);
    setTrialError(null);
    const id = ++trialReq.current;
    try {
      let res = await searchTrials(query, allPhases, region, finished === true);
      if (id !== trialReq.current) return;
      let fellBack = false;
      if (finished === undefined && res.length === 0) {
        res = await searchTrials(query, allPhases, region, true);
        if (id !== trialReq.current) return;
        fellBack = res.length > 0;
      }
      setTrials(res);
      setTrialFinished(finished === true || fellBack);
      setTrialFallback(fellBack);
    } catch (err: any) {
      if (id !== trialReq.current) return;
      setTrialError(err.message || 'Search failed.');
      setTrials([]);
    } finally {
      if (id === trialReq.current) setTrialLoading(false);
    }
  };

  // Switching region re-runs the current query against the other geography.
  const handleRegionChange = (region: TrialRegion) => {
    if (region === trialRegion) return;
    if (trialSearched && trialQuery) handleTrialSearch(trialQuery, trialAllPhases, region);
    else setTrialRegion(region);
  };

  // Cross-link from a drug detail sheet into the Pipeline tab, pre-searched.
  const handleViewTrials = (query: string) => {
    setTrialOrigin(detail);
    setDetail(null);
    setView('pipeline');
    handleTrialSearch(query);
  };

  const handleSearch = (query: string) => {
    if (!query) return;
    // A new question closes the previous answer — otherwise the side panel on
    // wide screens keeps showing the last drug next to unrelated results.
    setDetail(null);
    if (view === 'europe') setEuropeQuery(query);
    else if (view === 'novel') setNovelQuery(query);
    else if (view === 'critical') setCriticalQuery(query);
    else if (view === 'biomarker') setBiomarkerQuery(query);
    else if (view === 'devices') setDeviceQuery(query);
    else if (view === 'pipeline') handleTrialSearch(query);
    else handleDrugSearch(query);
  };

  const handleClearSearch = () => {
    setDetail(null);
    // Invalidate any in-flight search so its late response cannot repopulate the list.
    drugReq.current++;
    trialReq.current++;
    setSearchLoading(false);
    setTrialLoading(false);
    if (view === 'europe') {
      setEuropeQuery('');
    } else if (view === 'novel') {
      setNovelQuery('');
    } else if (view === 'critical') {
      setCriticalQuery('');
    } else if (view === 'biomarker') {
      setBiomarkerQuery('');
    } else if (view === 'devices') {
      setDeviceQuery('');
    } else if (view === 'pipeline') {
      setTrialSearched(false);
      setTrials([]);
      setTrialQuery('');
      setTrialError(null);
      setTrialAllPhases(false);
      setTrialFinished(false);
      setTrialFallback(false);
    } else {
      setIsSearchMode(false);
      setSearchData(null);
      setCurrentQuery('');
      setError(null);
    }
  };

  const activeData = isSearchMode ? searchData : defaultData;
  const approvalsLoading = loading || searchLoading;

  // Curated disease-class matches for the current search. One for a disease name
  // (e.g. "CML" -> 6 TKIs); several when a molecular target (e.g. "PD-1") spans
  // multiple classes.
  const diseaseMatches: DiseaseMatch[] =
    isSearchMode && view === 'approvals' ? findDiseaseMatches(currentQuery) : [];

  // flex-1 keeps the tabs stretched edge-to-edge on wide screens; min-w-fit +
  // whitespace-nowrap stops the label ever truncating, so on a phone the sixth
  // tab pushes the row wide enough to scroll horizontally instead of clipping.
  const tabClass = (active: boolean) =>
    `flex-1 min-w-fit whitespace-nowrap flex items-center justify-center gap-1 py-1.5 px-2 text-xs font-semibold rounded-lg transition-colors ${
      active ? 'bg-white text-blue-600 shadow-sm' : 'text-slate-500'
    }`;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 font-sans flex flex-col pb-[env(safe-area-inset-bottom)]">
      <DisclaimerGate />
      <header className="bg-white/80 backdrop-blur-xl border-b border-slate-200 sticky top-0 z-20 pt-[env(safe-area-inset-top)]">
        {updateAvailable && !offline && (
          <div role="status" className="bg-blue-50 border-b border-blue-200 px-4 py-1.5 flex items-center justify-center gap-2 text-[11px] font-medium text-blue-800">
            <span>A newer version of DrugRadar is available.</span>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-2 py-0.5 rounded-md bg-blue-600 text-white text-[11px] font-semibold active:bg-blue-700"
            >
              Reload
            </button>
          </div>
        )}
        {(offline || (liveFailed && emaCatalogueLoaded())) && (
          <div role="status" className="bg-amber-50 border-b border-amber-200 px-4 py-1.5 flex items-center justify-center gap-1.5 text-[11px] font-medium text-amber-800">
            <WifiOff size={12} aria-hidden="true" />
            <span>
              {offline ? 'Offline' : 'Live data not reachable'} — showing saved data
              {(() => {
                // Prefer the sources' own dates (what the data is current
                // through) over the release date (when the pipeline ran).
                const through = describeDataFreshness();
                if (through) return ` — ${through} (file integrity verified)`;
                const rel = getReleaseInfo();
                if (rel?.generated) { const rd = new Date(rel.generated); if (!isNaN(rd.getTime())) return ` — data release of ${rd.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} (file integrity verified)`; }
                const iso = getLastRefresh();
                if (!iso) return ' from this build’s shipped snapshots';
                const d = new Date(iso);
                return isNaN(d.getTime())
                  ? ''
                  : ` from your last sync on ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`;
              })()}
              . Always verify against the official label before prescribing.
            </span>
          </div>
        )}
        <div className="mx-auto w-full max-w-5xl">
        <div className="px-4 h-14 flex items-center justify-between">
          <div className="flex items-center space-x-2.5">
            <div className="bg-blue-600 p-1.5 rounded-lg text-white shadow-sm">
              <Stethoscope size={20} />
            </div>
            <div>
              <h1 className="text-lg font-bold text-slate-900 leading-none tracking-tight">DrugRadar</h1>
              <div className="flex items-center mt-0.5">
                <Database size={10} className="text-slate-400 mr-1" />
                <p className="text-[10px] text-slate-500 font-semibold uppercase tracking-wider">FDA + EMA Data</p>
              </div>
            </div>
          </div>
          <div className="flex items-center space-x-1">
            <button
              onClick={() => setGuideOpen(true)}
              className="p-2 text-slate-500 hover:text-blue-600 active:bg-slate-100 rounded-full transition-colors"
              aria-label="What you can do here"
            >
              <HelpCircle size={20} />
            </button>
            <button
              onClick={() => openGlossary()}
              className="p-2 text-slate-500 hover:text-blue-600 active:bg-slate-100 rounded-full transition-colors"
              aria-label="Glossary of regulatory terms"
            >
              <BookOpen size={20} />
            </button>
            <button
              onClick={() => setAlertsOpen(true)}
              className="relative p-2 text-slate-500 hover:text-indigo-600 active:bg-slate-100 rounded-full transition-colors"
              aria-label="Decision alerts"
            >
              <Bell size={20} />
              {watched.length > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 bg-indigo-600 rounded-full ring-2 ring-white" />
              )}
            </button>
            <InstallButton />
            {view === 'approvals' && !approvalsLoading && !error && !isSearchMode && (
              <button
                onClick={loadDefaultData}
                className="p-2 text-slate-500 hover:text-blue-600 active:bg-slate-100 rounded-full transition-colors"
                aria-label="Refresh Data"
              >
                <RefreshCw size={20} />
              </button>
            )}
          </div>
        </div>

        {/* Segmented control: Europe | Novel | Approvals | Pipeline */}
        <div className="px-4 pt-1">
          <div ref={tabStripRef} role="tablist" aria-label="Data views" className="flex gap-0.5 bg-slate-100 rounded-xl p-1 overflow-x-auto hide-scrollbar" style={{ scrollbarWidth: 'none' }}>
            <button role="tab" title="EU medicines: centrally authorised, expected and withdrawn (EMA)" aria-selected={view === 'europe'} className={tabClass(view === 'europe')} onClick={() => { setDetail(null); setView('europe'); }}>
              <Globe2 size={14} aria-hidden="true" /> Europe
            </button>
            <button role="tab" title="FDA's list of novel drug approvals by year" aria-selected={view === 'novel'} className={tabClass(view === 'novel')} onClick={() => { setDetail(null); setView('novel'); }}>
              <Sparkles size={14} aria-hidden="true" /> Novel
            </button>
            <button role="tab" title="US approvals and labels, live from openFDA" aria-selected={view === 'approvals'} className={tabClass(view === 'approvals')} onClick={() => { setDetail(null); setView('approvals'); }}>
              <Database size={14} aria-hidden="true" /> US
            </button>
            <button role="tab" title="Phase 3 trials from ClinicalTrials.gov" aria-selected={view === 'pipeline'} className={tabClass(view === 'pipeline')} onClick={() => { setDetail(null); setView('pipeline'); }}>
              <FlaskConical size={14} aria-hidden="true" /> Trials
            </button>
            <button role="tab" title="Biomarkers and companion diagnostics (EU)" aria-selected={view === 'biomarker'} className={tabClass(view === 'biomarker')} onClick={() => { setDetail(null); setView('biomarker'); }}>
              <Dna size={14} aria-hidden="true" /> Biomarkers
            </button>
            <button role="tab" title="US device approvals, clearances and recalls (openFDA)" aria-selected={view === 'devices'} className={tabClass(view === 'devices')} onClick={() => { setDetail(null); setView('devices'); }}>
              <Cpu size={14} aria-hidden="true" /> Devices
            </button>
            <button role="tab" title="EU Union list of critical medicines" aria-selected={view === 'critical'} className={tabClass(view === 'critical')} onClick={() => { setDetail(null); setView('critical'); }}>
              <ShieldPlus size={14} aria-hidden="true" /> Critical
            </button>
          </div>
        </div>

        <div className="px-4 pb-2 pt-2">
          <SearchBar
            key={view}
            mode={view}
            value={
              view === 'europe' ? europeQuery
              : view === 'novel' ? novelQuery
              : view === 'critical' ? criticalQuery
              : view === 'biomarker' ? biomarkerQuery
              : view === 'devices' ? deviceQuery
              : view === 'pipeline' ? (trialSearched ? trialQuery : '')
              : (isSearchMode ? currentQuery : '')
            }
            onSearch={handleSearch}
            onClear={handleClearSearch}
            isLoading={view === 'pipeline' ? trialLoading : view === 'approvals' ? searchLoading : false}
          />
        </div>
        </div>
      </header>

      <main className="flex-grow w-full">
        <div className="mx-auto w-full max-w-5xl pad:px-4 pad:pt-4 pad:flex pad:gap-6 pad:items-start">
          <div className="w-full max-w-md mx-auto sm:max-w-xl pad:max-w-none pad:mx-0 pad:flex-1 pad:min-w-0 pt-4 pad:pt-0">
        {view === 'europe' ? (
          <EuropeView
            key={`eu-${dataVersion}`}
            dataState={dataState}
            labelCheck={getEuLabelCheck() /* App re-renders when the label index arrives (setSmpcIndex) */}
            onRetryData={() => { setDataState('loading'); setDataAttempt((n) => n + 1); }}
            query={europeQuery}
            onSelect={setDetail}
            lastVisitISO={lastVisit}
            onSearchTrials={handleViewTrials}
            watchedTerms={watched}
            onWatchIndication={(t) => updateWatched([...watched, t])}
            onCompareDisease={handleCompareDisease}
          />
        ) : (view === 'critical' || view === 'biomarker' || view === 'novel') && !emaCatalogueLoaded() ? (
          /* The snapshots are applied together or not at all: no lists yet, not empty lists. */
          dataState === 'unavailable'
            ? <ErrorBox message="The data could not be loaded (no connection, or the server refused). This is not an empty list." onRetry={() => { setDataState('loading'); setDataAttempt((n) => n + 1); }} />
            : <div className="mt-20"><Loader message="Loading the data…" /></div>
        ) : view === 'critical' ? (
          <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
            <CriticalList key={`crit-${dataVersion}`} query={criticalQuery} onSearchTrials={handleViewTrials} />
          </div>
        ) : view === 'biomarker' ? (
          <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
            <BiomarkerList key={`bm-${dataVersion}`} query={biomarkerQuery} onCompare={handleCompareBiomarker} />
          </div>
        ) : view === 'devices' ? (
          <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
            <DeviceList query={deviceQuery} />
          </div>
        ) : view === 'novel' ? (
          <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
            <NovelList key={`novel-${dataVersion}`} query={novelQuery} onSelect={setDetail} />
          </div>
        ) : view === 'approvals' ? (
          approvalsLoading ? (
            <div className="mt-20">
              <Loader message={searchLoading ? `Searching FDA database for "${currentQuery}"...` : 'Loading recent FDA approvals...'} />
            </div>
          ) : error ? (
            <ErrorBox message={error} onRetry={isSearchMode ? () => handleDrugSearch(currentQuery) : loadDefaultData} />
          ) : activeData ? (
            <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
              {!isSearchMode && <AnnouncementBanner />}
              {!isSearchMode && pdufa.length > 0 && <PdufaList entries={pdufa} />}
              <div className="px-4 mb-4">
                <h2 className="text-xl font-bold text-slate-800">{isSearchMode ? 'Search Results' : 'Recent Approvals'}</h2>
                <p className="text-slate-500 text-xs mt-1 leading-relaxed">
                  {isSearchMode
                    ? `Found ${activeData.drugs.length} approved drug(s) matching "${currentQuery}".`
                    : 'The newest original FDA approvals (new NDAs and BLAs from Drugs@FDA, rebuilt nightly, plus CBER cell & gene therapies), with EMA authorisation dates. New formulations of existing drugs and generics are left out. Search by drug, ingredient, company, disease/indication, or class — or tap 351(k) Biosimilars or Cell & gene therapy.'}
                </p>
                {!isSearchMode && <UsFreshnessLine />}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-[11px] text-slate-500">
                  <span className="font-semibold text-slate-600">Official generics registers:</span>
                  <a href="https://www.fda.gov/drugs/drug-and-biologic-approval-and-ind-activity-reports/first-generic-drug-approvals" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-blue-600 active:text-blue-800 font-medium">
                    FDA First Generic Approvals <ExternalLink size={11} className="shrink-0" />
                  </a>
                  <a href="https://ec.europa.eu/health/documents/community-register/html/index_en.htm" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-blue-600 active:text-blue-800 font-medium">
                    EU Community Register <ExternalLink size={11} className="shrink-0" />
                  </a>
                </div>
              </div>
              {diseaseMatches.length > 0 && (
                <div className="px-4 mb-4 space-y-3">
                  {diseaseMatches.length > 1 && (
                    <p className="text-[13px] font-semibold text-emerald-800">
                      {diseaseMatches[0]?.target
                        ? `${diseaseMatches.length} drug classes include ${diseaseMatches[0].target.label} agents`
                        : `${diseaseMatches.length} drug classes match “${currentQuery}”`}
                    </p>
                  )}
                  {diseaseMatches.map((m) => (
                    <DiseaseClassCard key={m.entity.id} match={m} query={currentQuery} onCompare={handleCompareDisease} />
                  ))}
                </div>
              )}
              {isSearchMode && activeData.drugs.length === 0 && (
                <AnnouncementHint query={currentQuery} />
              )}
              <DrugList drugs={activeData.drugs} onSelect={setDetail} />
              {activeData.drugs.length > 0 && <SourceList sources={activeData.sources} />}
            </div>
          ) : null
        ) : (
          /* Pipeline view */
          <div>
            {trialOrigin && (
              <button
                onClick={() => setDetail(trialOrigin)}
                className="mx-4 mb-3 inline-flex items-center gap-1.5 text-sm font-semibold text-blue-600 active:text-blue-800"
              >
                <ArrowLeft size={16} /> Back to {trialOrigin.brandName}
              </button>
            )}
            <RegionToggle region={trialRegion} onChange={handleRegionChange} />
            {trialSearched && !trialError && (
              <StatusToggle
                finished={trialFinished}
                onChange={(fin) => {
                  if (trialLoading || (fin === trialFinished && !trialFallback)) return;
                  handleTrialSearch(trialQuery, trialAllPhases, trialRegion, fin ? true : undefined);
                }}
              />
            )}
            {trialLoading ? (
            <div className="mt-20">
              <Loader message={`Searching ${trialRegion === 'US' ? 'U.S.' : 'European'} late-stage trials for "${trialQuery}"...`} />
            </div>
          ) : trialError ? (
            <ErrorBox message={trialError} onRetry={() => handleTrialSearch(trialQuery)} />
          ) : !trialSearched ? (
            <div className="text-center py-16 px-6">
              <div className="bg-indigo-50 w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4">
                <FlaskConical className="text-indigo-500 w-8 h-8" />
              </div>
              <h3 className="text-lg font-semibold text-slate-700 mb-1">Drug pipeline</h3>
              <p className="text-slate-500 text-sm leading-relaxed">
                Search a drug or disease to see active <span className="font-semibold">Phase 3</span> trials from ClinicalTrials.gov — a signal of what's progressing toward approval. If none are running, the finished studies are shown instead.
              </p>
            </div>
          ) : trials.length === 0 ? (
            <TrialEmpty
              query={trialQuery}
              allPhases={trialAllPhases}
              finished={trialFinished}
              onShowAllPhases={() => handleTrialSearch(trialQuery, true)}
            />
          ) : (
            <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
              <div className="px-4 mb-4">
                <h2 className="text-xl font-bold text-slate-800">
                  {trialFinished ? 'Finished studies' : 'Pipeline'} — {trialAllPhases ? 'All phases' : 'Phase 3'}
                </h2>
                <p className="text-slate-500 text-xs mt-1 leading-relaxed">
                  {(() => { const total = lastTrialTotal(); return total && total > trials.length
                    ? `Showing the first ${trials.length} of ${total} matching studies`
                    : `Found ${trials.length} matching stud${trials.length === 1 ? 'y' : 'ies'}`; })()}
                  {' '}— {trialAllPhases ? 'all phases' : 'Phase 3 only'}, {trialFinished ? 'completed / terminated' : 'recruiting / active / enrolling by invitation'}, {trialRegion === 'US' ? 'USA' : 'Europe'}, for "{trialQuery}".
                  {trialFinished
                    ? ' Running, suspended, withdrawn and unregistered studies are not included: a selection, not the full development landscape.'
                    : ' Completed, withdrawn and unregistered studies are not included (see "Finished" above): a selection, not the full development landscape.'}
                  {' '}Source: ClinicalTrials.gov.
                </p>
                {trialFallback && (
                  <p role="status" className="mt-2 text-xs leading-relaxed text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                    No running {trialAllPhases ? '' : 'Phase 3 '}trials match "{trialQuery}" in {trialRegion === 'US' ? 'the USA' : 'Europe'} — showing the finished studies instead.
                    {!trialAllPhases && (
                      <>
                        {' '}
                        <button
                          onClick={() => handleTrialSearch(trialQuery, true)}
                          className="font-semibold underline underline-offset-2"
                        >
                          Search running trials in all phases
                        </button>
                      </>
                    )}
                  </p>
                )}
              </div>
              <TrialList trials={trials} />
            </div>
          )}
          </div>
        )}
          </div>

          {/* Wide screens (iPad landscape / desktop): persistent detail pane. Entries of the
              Devices, Biomarkers and Trials tabs never open in it — there it only appears
              when a medicine is already selected, not as an empty "Select a medicine". */}
          {isWide && (detail || !['devices', 'biomarker', 'pipeline'].includes(view)) && (
            <aside className="hidden pad:block w-[360px] xl:w-[380px] shrink-0 sticky top-[11.5rem] max-h-[calc(100vh-12.5rem)] overflow-y-auto pb-6">
              {detail ? (
                <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 relative">
                  <button
                    onClick={() => setDetail(null)}
                    className="absolute top-4 right-4 p-2 text-slate-400 hover:text-slate-600 bg-slate-50 rounded-full z-10"
                    aria-label="Close detail"
                  >
                    <X size={18} />
                  </button>
                  <DrugDetailContent
                    data={detail}
                    onViewTrials={handleViewTrials}
                    onOpenGlossary={openGlossary}
                    onToggleCompare={toggleCompare}
                    inCompare={inCompare(detail)}
                    onCompareEuUs={euUsAvailable(detail) ? () => setEuUsSlug(labelSlug(detail)) : undefined}
                    euUsButtonLabel={euUsButtonLabelFor(detail)}
                  />
                </div>
              ) : (
                <DetailPlaceholder />
              )}
            </aside>
          )}
        </div>
      </main>

      <footer className="w-full max-w-md mx-auto sm:max-w-xl pad:max-w-5xl px-4 pt-5 pb-[calc(env(safe-area-inset-bottom)+2rem)] mt-2 border-t border-slate-200">
        <p className="text-[11px] leading-relaxed text-slate-400">
          <span className="font-semibold text-slate-500">For informational purposes only — not medical advice.</span>{' '}
          DrugRadar is an independent project and is <span className="font-medium text-slate-500">not affiliated with, endorsed by, or verified by</span> the
          FDA, the EMA, or the U.S. National Library of Medicine. It aggregates public
          regulatory data (FDA, EMA, ClinicalTrials.gov) that may be incomplete, delayed,
          or inaccurate; estimated decision dates, auto-parsed indication details,
          on-device reminders, and exported calendar events are approximate — a calendar
          entry created from the app carries an estimated date that may change or never
          occur. Glossary entries, comparison views, and
          shared summaries are simplified, machine-generated aids. Full-text label sections
          are automatically extracted, abbreviated snapshots that may be truncated, contain
          extraction errors, or be out of date — the live linked EMA SmPC / FDA label is the
          only authoritative version. The EU SmPC and the US Prescribing Information are
          distinct legal documents that apply only in their own jurisdiction and are
          <span className="font-medium text-slate-500"> not interchangeable</span>.
          DrugRadar is <span className="font-medium text-slate-500">not a clinical decision-support tool</span> and
          is not a substitute for professional medical judgment or the official product
          information. Do not use it to diagnose, treat, prescribe, or make any dosing or
          clinical decision; always verify against the current official label first.
          Authorisation does not imply availability or reimbursement. Provided
          <span className="font-medium text-slate-500"> “as is”, without warranty of any kind</span>; to the maximum
          extent permitted by law the developer accepts no liability for any loss, injury,
          or damage arising from its use. You use it entirely at your own risk and remain
          solely responsible for all clinical decisions.
        </p>
        <a
          href="privacy.html"
          className="inline-block mt-2 text-[11px] font-medium text-slate-400 underline decoration-slate-300 underline-offset-2"
        >
          Privacy &amp; full disclaimer
        </a>
      </footer>

      {/* Compare tray — appears once at least one drug is selected for comparison. */}
      {compare.length > 0 && (
        <div className="fixed bottom-0 inset-x-0 z-40 px-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] pt-3 bg-gradient-to-t from-slate-900/10 to-transparent pointer-events-none">
          <div className="mx-auto w-full max-w-xl bg-white border border-slate-200 shadow-lg rounded-2xl p-2.5 flex items-center gap-2 pointer-events-auto">
            <GitCompare size={18} className="text-emerald-600 shrink-0 ml-1" />
            <div className="flex-1 min-w-0 flex flex-wrap gap-1.5">
              {compare.map((d) => (
                <span
                  key={drugKey(d)}
                  className="inline-flex items-center gap-1 bg-slate-100 rounded-lg px-2 py-1 text-xs font-semibold text-slate-700 min-w-0"
                >
                  <span className="truncate max-w-[7rem]">{d.brandName}</span>
                  <button onClick={() => removeFromCompare(drugKey(d))} aria-label={`Remove ${d.brandName}`}>
                    <X size={12} className="text-slate-400 hover:text-red-500" />
                  </button>
                </span>
              ))}
              {compare.length === 1 && (
                <span className="inline-flex items-center text-xs text-slate-400 px-1">Pick one more…</span>
              )}
            </div>
            {labelReady ? (
              <>
                {/* Regulatory snapshot is now secondary; the full-label
                    comparison is the prominent primary action. */}
                <button
                  onClick={() => setCompareOpen(true)}
                  className="shrink-0 px-3 py-2 rounded-xl text-sm font-semibold bg-white text-slate-600 border border-slate-200 active:bg-slate-50 transition-colors"
                  aria-label="Regulatory overview"
                >
                  Overview
                </button>
                <button
                  onClick={() => setSmpcOpen(true)}
                  className="shrink-0 inline-flex items-center gap-1 px-3.5 py-2 rounded-xl text-sm font-semibold bg-emerald-600 text-white active:bg-emerald-700 transition-colors"
                  aria-label="Compare full labels"
                >
                  <FileText size={15} /> Compare labels
                </button>
              </>
            ) : (
              <button
                onClick={() => setCompareOpen(true)}
                disabled={compare.length < 2}
                className="shrink-0 px-3.5 py-2 rounded-xl text-sm font-semibold bg-emerald-600 text-white active:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 transition-colors"
              >
                Compare
              </button>
            )}
            <button
              onClick={clearCompare}
              className="shrink-0 p-2 rounded-xl text-slate-400 hover:text-red-500 active:bg-slate-100 transition-colors"
              aria-label="Clear comparison"
              title="Clear comparison"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}

      {detail && (
        <DrugDetail
          data={detail}
          onClose={() => setDetail(null)}
          onViewTrials={handleViewTrials}
          onOpenGlossary={openGlossary}
          onToggleCompare={toggleCompare}
          inCompare={inCompare(detail)}
          onCompareEuUs={euUsAvailable(detail) ? () => setEuUsSlug(labelSlug(detail)) : undefined}
          euUsButtonLabel={euUsButtonLabelFor(detail)}
        />
      )}

      {alertsOpen && (
        <AlertsPanel
          watched={watched}
          onChange={updateWatched}
          onSelect={setDetail}
          onClose={() => setAlertsOpen(false)}
        />
      )}

      {glossaryOpen && (
        <GlossaryModal initialId={glossaryId} onClose={() => setGlossaryOpen(false)} />
      )}

      {guideOpen && (
        <WelcomeGuide
          onClose={closeGuide}
          onOpenAlerts={() => {
            closeGuide();
            setAlertsOpen(true);
          }}
          onOpenGlossary={() => {
            closeGuide();
            setGlossaryOpen(true);
          }}
        />
      )}
      {smpcOpen && labelReady && (
        <LabelComparePanel
          integrity={labelIntegrity}
          columns={trayColumns}
          available={labelAvailable}
          corpusDates={corpusDates}
          onClose={() => setSmpcOpen(false)}
        />
      )}
      {euUsSlug && (
        <LabelComparePanel
          integrity={labelIntegrity}
          columns={[
            { slug: euUsSlug, source: 'eu' },
            { slug: euUsSlug, source: 'us' },
          ] as LabelColumn[]}
          available={labelAvailable}
          corpusDates={corpusDates}
          onClose={() => setEuUsSlug(null)}
        />
      )}

      {compareOpen && compare.length >= 2 && (
        <ComparePanel
          items={compare}
          onClose={() => setCompareOpen(false)}
          onRemove={removeFromCompare}
          labelCount={compareLabelCount}
          onCompareLabels={viewCompareLabels}
        />
      )}
      {labelViewCols && (
        <LabelComparePanel
          integrity={labelIntegrity}
          columns={labelViewCols}
          available={labelAvailable}
          corpusDates={corpusDates}
          onClose={() => setLabelViewCols(null)}
        />
      )}
    </div>
  );
}

// USA vs Europe segmented control for the pipeline. ClinicalTrials.gov is a
// global registry; this scopes results to trials with a site in the chosen
// geography. Switching re-runs the active query (handled by the parent).
const RegionToggle: React.FC<{
  region: TrialRegion;
  onChange: (r: TrialRegion) => void;
}> = ({ region, onChange }) => {
  const opt = (active: boolean) =>
    `flex-1 flex items-center justify-center gap-1.5 py-1.5 text-sm font-semibold rounded-lg transition-colors ${
      active ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500'
    }`;
  return (
    <div className="px-4 pt-1 pb-3">
      <div className="flex bg-slate-100 rounded-xl p-1">
        <button className={opt(region === 'US')} onClick={() => onChange('US')}>
          🇺🇸 USA
        </button>
        <button className={opt(region === 'EU')} onClick={() => onChange('EU')}>
          🇪🇺 Europe
        </button>
      </div>
    </div>
  );
};

// Running vs finished studies. "Running" falls back to finished on its own when
// nothing is running; "Finished" is the explicit way to see completed and
// terminated studies of a medicine that also has running ones.
const StatusToggle: React.FC<{
  finished: boolean;
  onChange: (finished: boolean) => void;
}> = ({ finished, onChange }) => {
  const opt = (active: boolean) =>
    `flex-1 flex items-center justify-center gap-1.5 py-1.5 text-sm font-semibold rounded-lg transition-colors ${
      active ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500'
    }`;
  return (
    <div className="px-4 pb-3 -mt-1">
      <div className="flex bg-slate-100 rounded-xl p-1" role="group" aria-label="Study status">
        <button className={opt(!finished)} aria-pressed={!finished} onClick={() => onChange(false)}>
          Running
        </button>
        <button className={opt(finished)} aria-pressed={finished} onClick={() => onChange(true)}>
          Finished
        </button>
      </div>
    </div>
  );
};

// An empty Phase-3 result is a signal, not a dead-end: many diseases/drugs have
// only earlier-phase active trials. Offer to broaden the search to all phases,
// plus a direct ClinicalTrials.gov link — mirroring the Europe tab's SmartEmpty.
const TrialEmpty: React.FC<{
  query: string;
  allPhases: boolean;
  finished: boolean; // true = the user asked for finished studies only
  onShowAllPhases: () => void;
}> = ({ query, allPhases, finished, onShowAllPhases }) => {
  const q = query.trim();
  const btn =
    'w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors';
  return (
    <div className="text-center py-12 px-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="bg-slate-100 w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-3">
        <FlaskConical className="text-slate-400 w-7 h-7" />
      </div>
      <p className="text-slate-700 text-sm font-semibold">
        {`No ${finished ? 'finished' : 'running or finished'} ${allPhases ? '' : 'Phase 3 '}trials match "${q}".`}
      </p>
      <p className="text-slate-500 text-xs mt-1.5 leading-relaxed max-w-xs mx-auto">
        {allPhases
          ? `This searched ${finished ? 'completed and terminated' : 'running, completed and terminated'} studies on ClinicalTrials.gov across all phases, with a site in the selected region.`
          : 'There may be earlier-phase studies, or studies without a site in the selected region.'}
      </p>
      <div className="mt-5 space-y-2 max-w-xs mx-auto">
        {!allPhases && (
          <button onClick={onShowAllPhases} className={`${btn} bg-indigo-600 text-white active:bg-indigo-700`}>
            <FlaskConical size={15} /> Search all phases for "{q}"
          </button>
        )}
        {q && (
          <a
            href={`https://clinicaltrials.gov/search?term=${encodeURIComponent(q)}`}
            target="_blank"
            rel="noopener noreferrer"
            className={`${btn} bg-slate-100 text-slate-700 active:bg-slate-200`}
          >
            Open on ClinicalTrials.gov →
          </a>
        )}
      </div>
    </div>
  );
};

// Empty state for the wide-screen detail pane before a drug is chosen.
const DetailPlaceholder: React.FC = () => (
  <div className="bg-white/60 rounded-2xl border border-dashed border-slate-200 p-8 text-center">
    <div className="bg-slate-100 w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-3">
      <Pill className="text-slate-300 w-7 h-7" />
    </div>
    <p className="text-sm font-semibold text-slate-500">Select a medicine</p>
    <p className="text-xs text-slate-400 mt-1 leading-relaxed">
      Tap any entry to see its regulatory status, indication facts, your notes, and comparison options here.
    </p>
  </div>
);

const ErrorBox: React.FC<{ message: string; onRetry: () => void }> = ({ message, onRetry }) => (
  <div className="mx-4 mt-8 bg-red-50 border border-red-200 rounded-2xl p-6 flex flex-col items-center justify-center text-center space-y-4">
    <AlertCircle className="w-12 h-12 text-red-500" />
    <div>
      <h3 className="text-lg font-semibold text-red-800">Connection Error</h3>
      <p className="text-red-600 text-sm mt-1">{message}</p>
    </div>
    <button
      onClick={onRetry}
      className="mt-4 px-6 py-2.5 bg-red-600 active:bg-red-700 text-white rounded-xl font-medium transition-colors flex items-center space-x-2 shadow-sm"
    >
      <RefreshCw size={16} />
      <span>Try Again</span>
    </button>
  </div>
);
