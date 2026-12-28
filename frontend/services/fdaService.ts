import { substanceKey } from './euOutlook';
import { Drug, DrugDataResponse, Source } from '../types';
import { allNovelApprovals } from './novelApprovals';
import { UNTRACKED_PENDING_DAYS, untrackedPendingNote, usLabelEntry, usLabelNote } from './labelQueue';
import { curatedUsLabel, hasUsLabel } from './usLabels';
import { setFdaApplications } from './drugsAtFda';
import { usNorm } from './usStatus';

/**
 * openFDA + EMA data service.
 *
 * - FDA approval data (dates, sponsor, names, class, biosimilar/351(k) status)
 *   comes from the Drugs@FDA dataset via the public openFDA API.
 * - Indication text is enriched from the openFDA drug labeling endpoint.
 * - EMA marketing-authorisation dates come from a bundled snapshot of the EMA's
 *   official "Download medicine data" report (EMA has no live query API), keyed
 *   by INN. Regenerate with scripts/build-ema-data.py.
 *
 * Everything maps to a real regulatory record — nothing is model-generated.
 */

const DRUGSFDA_API = 'https://api.fda.gov/drug/drugsfda.json';
const LABEL_API = 'https://api.fda.gov/drug/label.json';

interface EmaRec { d: string; n: string; u: string; b: boolean; k?: number }
// A lookup answer: `exact` = matched by product name; otherwise the INN matched
// and `ambiguous` says several EU products share that substance (Itvisma vs
// Zolgensma, biosimilars) — then no product-specific date may be shown.
// ema-medicines.json is { generated, byInn, authorised, pipeline }; the FDA
// tabs enrich approvals from the INN index only. Starts empty; liveData.ts
// loads the shipped snapshot at startup.
let emaData: Record<string, EmaRec> = {};
let emaByName: Record<string, EmaRec> = {};
// Active substances per EU product (lower-case name → normalised substance
// keys). byInn files a combination under each of its substances ('bictegravir'
// → Biktarvy), so a substance hit is only the same medicine when the substance
// counts agree; combinations are matched on their full substance set instead.
let emaComponents: Record<string, number> = {};
let emaCombos: Record<string, EmaRec> = {};

const comboKey = (keys: Iterable<string>): string => [...new Set(keys)].filter(Boolean).sort().join('+');

// Swap in a fresher snapshot fetched at runtime (see services/liveData.ts).
export const __setFdaEmaData = (d: {
  byInn?: Record<string, EmaRec>; byName?: Record<string, EmaRec>;
  authorised?: { n?: string; inn?: string; d?: string; url?: string }[];
  gone?: { n?: string; inn?: string }[];
}): void => {
  emaData = d.byInn || {};
  emaByName = d.byName || {};
  emaComponents = {};
  emaCombos = {};
  for (const x of [...(d.authorised || []), ...(d.gone || [])]) {
    if (x.n && x.inn) emaComponents[x.n.toLowerCase()] = new Set(x.inn.split(';').map(substanceKey).filter(Boolean)).size;
  }
  // Authorised combinations by substance set; the earliest product represents
  // the set, `k` counts the products sharing it (then shown as 'same substance').
  for (const x of d.authorised || []) {
    if (!x.n || !x.inn || !x.d || !x.inn.includes(';')) continue;
    const key = comboKey(x.inn.split(';').map(substanceKey));
    const prev = emaCombos[key];
    const k = (prev?.k || (prev ? 1 : 0)) + 1;
    emaCombos[key] = !prev || x.d < prev.d ? { d: x.d, n: x.n, u: x.url || '', b: false, k } : { ...prev, k };
  }
};

// CBER cell & gene therapy snapshot, keyed by BLA application number. These
// products are absent from Drugs@FDA, which carries no approval date or pharm
// class in the label endpoint — so we supply the official FDA approval date and
// a descriptive class here. Regenerate with scripts/build-cgt-data.py.
// n/g/m/i (brand, generic, manufacturer, indication) let the US tab list a
// product even when openFDA carries no label record for it yet (new approvals,
// cord-blood units, withdrawn products such as Roctavian or Beqvez).
export interface CgtRec { d: string; c: string; n?: string; g?: string; m?: string; i?: string }
let cgtData: Record<string, CgtRec> = {};

// Swap in a fresher snapshot fetched at runtime (see services/liveData.ts).
export const __setCgtData = (d: Record<string, CgtRec>): void => {
  cgtData = d;
  setFdaApplications('cgt', Object.entries(d || {}).map(([bla, c]): [string | undefined, string] => [c.n, bla]));
};
/** The CBER snapshot as a list — read by the Europe tab's EU → US lookup (services/usApproval.ts). */
export const cgtRecords = (): CgtRec[] => Object.values(cgtData);

const OPENFDA_SOURCE: Source = {
  title: 'Drugs@FDA — U.S. Food & Drug Administration (openFDA)',
  uri: 'https://open.fda.gov/apis/drug/drugsfda/',
};
const EMA_SOURCE: Source = {
  title: 'European Medicines Agency — medicine data (EPAR)',
  uri: 'https://www.ema.europa.eu/en/medicines/download-medicine-data',
};
const CBER_SOURCE: Source = {
  title: 'FDA CBER — Approved Cellular and Gene Therapy Products',
  uri: 'https://www.fda.gov/vaccines-blood-biologics/cellular-gene-therapy-products/approved-cellular-and-gene-therapy-products',
};
const NOVEL_SOURCE: Source = {
  title: 'FDA CDER — Novel Drug Approvals (current year)',
  uri: 'https://www.fda.gov/drugs/novel-drug-approvals-fda',
};
const LABEL_SOURCE: Source = {
  title: 'FDA Structured Product Labeling (openFDA drug labels)',
  uri: 'https://open.fda.gov/apis/drug/label/',
};
// FDA Oncology Center of Excellence — the authoritative running feed of
// oncology / hematologic-malignancy approval notifications. Surfaced when the
// result set is oncology-related.
const FDA_ONCOLOGY_SOURCE: Source = {
  title: 'FDA Oncology Center of Excellence — cancer & hematologic-malignancy approval notifications',
  uri: 'https://www.fda.gov/drugs/resources-information-approved-drugs/oncology-cancerhematologic-malignancies-approval-notifications#updates',
};

const ONC_RE = /neoplasm|carcinoma|\bcancer\b|\btumou?r\b|oncolog|antineoplastic|leukaemi|leukemi|lymphoma|myeloma|melanoma|sarcoma|glioma|malignan/i;
const isOncology = (d: Drug): boolean => ONC_RE.test(`${d.indication || ''} ${d.drugClass || ''}`);

// FDA's list of first-time generic (ANDA) approvals — the authoritative US
// generics register, complementing the EU Community Register.
const FDA_FIRST_GENERIC_SOURCE: Source = {
  title: 'FDA First Generic Drug Approvals — U.S. Food & Drug Administration',
  uri: 'https://www.fda.gov/drugs/drug-and-biologic-approval-and-ind-activity-reports/first-generic-drug-approvals',
};

// FDA records are ALL-CAPS; render them more readably.
const titleCase = (s?: string): string => {
  if (!s) return '';
  return s
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\b(Hcl|Hci|Xr|Er|Sr|Ir|Ii|Iii|Iv|Hd|Otc|Fda|Ema)\b/g, (m) => m.toUpperCase());
};

// "20240426" -> "2024-04-26"
const formatDate = (yyyymmdd?: string): string => {
  if (!yyyymmdd || yyyymmdd.length !== 8) return 'N/A';
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
};

const cleanClass = (cls?: string): string =>
  (cls || '').replace(/\s*\[(EPC|MoA|PE|CS|EXT)\]\s*$/i, '').trim();

const cleanIndication = (raw?: string): string => {
  if (!raw) return '';
  let t = raw.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[\d.\s]*INDICATIONS\s+(?:AND|&)\s+USAGE(?:\s+SECTION)?[\s:.-]*/i, '').trim();
  if (t.length > 260) t = t.slice(0, 260).replace(/\s+\S*$/, '') + '…';
  return t;
};

// Look up an EMA marketing-authorisation record by active ingredient / generic
// name, trying the full normalized name and its first token (drops salt forms).
// Product identity first (brand names), substance second. A substance match
// shared by several EU products is returned with `ambiguous` so callers show
// 'same substance authorised' instead of another product's date and EPAR link.
// `usSubstances` = the US product's active substances, when known: a
// combination is matched on its whole substance set, and a single-substance
// hit on an EU product with a different substance count is another medicine
// (US Bixlenvo, bictegravir + lenacapavir, is not EU Biktarvy).
type EmaHit = EmaRec & { ambiguous?: boolean };
const lookupEma = (names: (string | undefined)[], brands: (string | undefined)[] = [], usSubstances: string[] = []): EmaHit | undefined => {
  for (const b of brands) {
    const key = String(b || '').toLowerCase().trim();
    if (key && emaByName[key]) return emaByName[key];
  }
  const usKeys = new Set(usSubstances.flatMap((n) => n.split(/[,;/]|\band\b/i)).map(substanceKey).filter(Boolean));
  if (usKeys.size > 1) {
    // A combination is only the same medicine as an EU combination of exactly
    // these substances; one shared substance proves nothing.
    const combo = emaCombos[comboKey(usKeys)];
    return combo ? (combo.k && combo.k > 1 ? { ...combo, ambiguous: true } : combo) : undefined;
  }
  for (const raw of names) {
    if (!raw) continue;
    const norm = raw.toLowerCase().trim();
    // Full name, then without salt words, then its first word ('sodium
    // glycerophosphate' must not fall back to 'sodium' → Ammonaps).
    const bare = substanceKey(norm);
    const first = bare.split(' ')[0];
    const hit = emaData[norm] || (bare && emaData[bare]) || (first && emaData[first]) || undefined;
    if (!hit) continue;
    const euCount = emaComponents[hit.n.toLowerCase()];
    if (usKeys.size === 1 && euCount && euCount !== 1) continue;
    return hit.k && hit.k > 1 ? { ...hit, ambiguous: true } : hit;
  }
  return undefined;
};
// How an EMA hit is shown on a US-sourced card.
const emaDateFor = (ema: EmaHit | undefined): string => (ema ? (ema.ambiguous ? `Same substance in EU (${ema.n}, ${ema.d})` : ema.d) : 'Not in EMA');
const emaUrlFor = (ema: EmaHit | undefined): string | undefined => (ema && !ema.ambiguous ? ema.u || undefined : undefined);

// Public EMA-by-substance lookup (date + EPAR url) for offline enrichment of the
// curated disease catalog. Returns the earliest central MA record for an INN.
export const lookupEmaRec = (name: string): { d: string; u: string } | undefined => {
  const r = lookupEma([name]);
  return r ? { d: r.d, u: r.u } : undefined;
};

interface FdaSubmission {
  submission_type?: string;
  submission_status?: string;
  submission_status_date?: string;
  submission_class_code?: string;
}
interface FdaResult {
  application_number?: string;
  sponsor_name?: string;
  submissions?: FdaSubmission[];
  products?: Array<{
    brand_name?: string;
    reference_drug?: string;
    dosage_form?: string;
    route?: string;
    active_ingredients?: Array<{ name?: string }>;
  }>;
  openfda?: {
    generic_name?: string[];
    brand_name?: string[];
    substance_name?: string[];
    pharm_class_epc?: string[];
    pharm_class_moa?: string[];
    manufacturer_name?: string[];
  };
}

const mapResult = (r: FdaResult, id: number): { drug: Drug; appNo?: string } | null => {
  const products = r.products || [];
  if (products.length === 0) return null;

  const product = products.find((p) => p.reference_drug === 'Yes') || products[0];
  const of = r.openfda || {};

  const orig = (r.submissions || []).find(
    (s) => s.submission_type === 'ORIG' && s.submission_status === 'AP'
  );

  // 351(k) biosimilar = a submission carries the BIOSIMILAR class code.
  const is351k = (r.submissions || []).some(
    (s) => (s.submission_class_code || '').toUpperCase() === 'BIOSIMILAR'
  );

  const brandName =
    titleCase(product.brand_name) || titleCase(of.brand_name?.[0]) || 'Unknown';

  const ingredientNames = (product.active_ingredients || []).map((a) => a.name).filter(Boolean) as string[];
  const genericName =
    titleCase(of.generic_name?.[0]) || titleCase(ingredientNames.join(', ')) || '—';

  const drugClass =
    cleanClass(of.pharm_class_epc?.[0]) ||
    cleanClass(of.pharm_class_moa?.[0]) ||
    [titleCase(product.dosage_form), titleCase(product.route)].filter(Boolean).join(' · ') ||
    '';

  const company = titleCase(r.sponsor_name) || titleCase(of.manufacturer_name?.[0]) || '—';

  // EMA approval date by INN / active ingredient.
  const ema = lookupEma([
    of.generic_name?.[0],
    of.substance_name?.[0],
    ingredientNames[0],
  ], [product.brand_name, ...(of.brand_name || [])], ingredientNames);

  return {
    appNo: r.application_number,
    drug: {
      id,
      brandName,
      genericName,
      applicationNumber: r.application_number,
      indication: '', // filled in by enrichWithIndications()
      drugClass: drugClass || undefined,
      company,
      fdaApprovalDate: formatDate(orig?.submission_status_date),
      emaApprovalDate: emaDateFor(ema),
      emaUrl: emaUrlFor(ema),
      is351k,
      applicationDate351k: is351k ? formatDate(orig?.submission_status_date) : undefined,
    },
  };
};

// Repackagers file their own copy of a label under the manufacturer's application
// number and rarely update it (same list as scripts/uspi/extract-all.mjs).
const REPACKAGER = /\b(A-S Medication Solutions|Aphena Pharma|Asclemed|Bryant Ranch|Cardinal Health|Henry Schein|NuCare|Redpharm|RPK Pharmaceuticals|DOH Central Pharmacy|Proficient Rx|ProPharma Distribution|RemedyRepack|Sportpharm|Direct[_ ]?Rx|Quality Care Products|PD-Rx|Preferred Pharmaceuticals|Aidarex|Lake Erie Medical|Northwind|Medsource|Unit Dose Services|Physicians Total Care|Rebel Distributors|Golden State Medical Supply|H\.?J\.? Harkins|Denton Pharma|NorthStar Rx|Coupler)\b|repack|prepack|pharmacy\b/i;
const isRepackagerLabel = (r: LabelResult): boolean => REPACKAGER.test(r.openfda?.manufacturer_name?.[0] || '');
// The manufacturer's own label first, then the newest version.
const labelOrder = (a: LabelResult, b: LabelResult): number =>
  (Number(isRepackagerLabel(a)) - Number(isRepackagerLabel(b))) || String(b.effective_time || '').localeCompare(String(a.effective_time || ''));

interface LabelResult {
  effective_time?: string;
  indications_and_usage?: string[];
  openfda?: {
    application_number?: string[];
    brand_name?: string[];
    generic_name?: string[];
    substance_name?: string[];
    manufacturer_name?: string[];
    pharm_class_epc?: string[];
    pharm_class_moa?: string[];
    route?: string[];
  };
}

// Indications already looked up this session, by application number. Label
// records are large (one query returns ~10 MB of full label text), and the
// start-up list is loaded twice, often at the same moment (shipped data, then
// live data), so never ask openFDA again for an application we already have —
// and let an identical request still in flight be shared rather than repeated.
const indicationCache = new Map<string, string>();
const inflight = new Map<string, Promise<void>>();

const fetchIndications = async (clause: string): Promise<void> => {
  try {
    const params = new URLSearchParams({
      search: `openfda.application_number:(${clause})`,
      limit: '100',
    });
    const res = await fetch(`${LABEL_API}?${params.toString()}`);
    if (!res.ok) return;
    const json = await res.json();
    const results: LabelResult[] = (json.results || []).sort(labelOrder); // first label per application wins
    for (const r of results) {
      const indication = cleanIndication(r.indications_and_usage?.[0]);
      if (!indication) continue;
      for (const app of r.openfda?.application_number || []) {
        if (!indicationCache.has(app)) indicationCache.set(app, indication);
      }
    }
  } catch {
    /* best-effort */
  }
};

const enrichWithIndications = async (drugs: Drug[], appNos: (string | undefined)[]): Promise<void> => {
  const valid = [...new Set(appNos.filter((a): a is string => !!a && !indicationCache.has(a)))];
  if (valid.length > 0) {
    const clause = valid.map((a) => `"${a}"`).join(' ');
    let p = inflight.get(clause);
    if (!p) {
      p = fetchIndications(clause).finally(() => inflight.delete(clause));
      inflight.set(clause, p);
    }
    await p;
  }
  drugs.forEach((drug, i) => {
    const app = appNos[i];
    if (app && indicationCache.has(app)) {
      drug.indication = indicationCache.get(app)!;
      drug.indicationSource = 'label'; // the SPL label's own text now — no longer a roster / curated summary
    }
  });
};

// Approval → label reconciliation queue (pending-labels.json, rebuilt nightly
// by scripts/label-reconciliation.py): for every recently approved product it
// records whether the official prescribing information has been found and
// verified. A VERIFIED entry carries the Indications and Usage text, so the
// app shows the official wording even where the live query above finds
// nothing — openFDA links a label to its application number only after
// harmonisation, which can take months — or when the device is offline.
// The verified label text for the detail sheet: same clean-up as the card text
// but cut at a sentence end after ~1,200 characters instead of mid-sentence
// at 260 (the Indications and Usage section repeats its lead sentence in the
// numbered subsection, so the whole section is rarely useful on a phone).
const FULL_INDICATION_CAP = 1200;
const longIndication = (raw: string): string => {
  let t = raw.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[\d.\s]*INDICATIONS\s+(?:AND|&)\s+USAGE(?:\s+SECTION)?[\s:.-]*/i, '').trim();
  if (t.length <= FULL_INDICATION_CAP) return t;
  const head = t.slice(0, FULL_INDICATION_CAP);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.'));
  return (end > 200 ? head.slice(0, end + 1) : head.replace(/\s+\S*$/, '')) + ' …';
};

const applyLabelQueueTo = (d: Drug, app?: string): Drug => {
  if (app) d.applicationNumber = app;
  const e = usLabelEntry(app, d.brandName);
  if (!e) {
    // Zenddmya, 21.12.2026: on CBER's list, but not in the nightly queue yet — without
    // this the card showed a summary and said nothing about the missing label.
    const age = Date.now() - Date.parse(d.fdaApprovalDate);
    if ((!d.indication || d.indicationSource === 'summary') && age <= UNTRACKED_PENDING_DAYS * 864e5 && !hasUsLabel(d.brandName)) {
      d.labelStatus = 'pending';
      d.labelStatusNote = untrackedPendingNote(!!d.indication);
    }
    return d;
  }
  if (e.status === 'LABEL_VERIFIED' && e.label?.indications) {
    if (!d.indication || d.indicationSource === 'summary') {
      d.indication = cleanIndication(e.label.indications) || e.label.indications;
      d.indicationSource = 'label';
    }
    // By here the source is never a summary (a summary was just replaced above).
    d.indicationFull = longIndication(e.label.indications);
    d.labelStatus = 'verified';
  } else if (d.indication && d.indicationSource !== 'summary') {
    d.labelStatus = 'available';  // openFDA answered just now; the nightly check has not verified it yet
  } else {
    d.labelStatus = 'pending';
  }
  d.labelStatusNote = usLabelNote(e, d.labelStatus);
  return d;
};
const applyLabelQueue = (drugs: Drug[], appNos: (string | undefined)[]): void => {
  drugs.forEach((d, i) => applyLabelQueueTo(d, appNos[i]));
};

// The pipeline's checked US label (manufacturer's own, see services/usLabels.ts)
// replaces the live query's text on cards of the same product — full Indications
// and Usage for the detail sheet, the usual short form for the card. A verified
// entry of the approval → label queue stays as it is.
const applyCuratedUsLabels = async (drugs: Drug[]): Promise<void> => {
  await Promise.all(drugs.map(async (d) => {
    if (d.labelStatus === 'verified' && d.indicationFull) return;
    const c = await curatedUsLabel(d.brandName);
    if (!c) return;
    d.indication = cleanIndication(c.indications);
    d.indicationFull = longIndication(c.indications);
    d.indicationSource = 'label';
    if (!usLabelEntry(d.applicationNumber, d.brandName)) { delete d.labelStatus; delete d.labelStatusNote; }
    if (c.labeler && REPACKAGER.test(d.company || '')) d.company = titleCase(c.labeler);
  }));
};

const buildSources = (drugs: Drug[], usedLabelApi = false, usedCber = false): Source[] => {
  if (!drugs.length) return [];
  const sources = [OPENFDA_SOURCE];
  if (usedLabelApi) sources.push(LABEL_SOURCE);
  if (usedCber) sources.push(CBER_SOURCE);
  if (drugs.some((d) => d.emaApprovalDate && d.emaApprovalDate !== 'Not in EMA')) {
    sources.push(EMA_SOURCE);
  }
  if (drugs.some(isOncology)) sources.push(FDA_ONCOLOGY_SOURCE);
  sources.push(FDA_FIRST_GENERIC_SOURCE);
  return sources;
};

// Map an SPL label record to a Drug. Used as a fallback for products that are
// NOT in Drugs@FDA — chiefly CBER-regulated cell & gene therapies (e.g. Casgevy,
// CAR-T) and other biologics. The label endpoint has no reliable approval date
// (effective_time is the label-revision date), so fdaApprovalDate is left 'N/A'.
const mapLabelResult = (r: LabelResult, id: number): Drug | null => {
  const of = r.openfda || {};
  const brandName = titleCase(of.brand_name?.[0]);
  const genericName = titleCase(of.generic_name?.[0]) || titleCase(of.substance_name?.[0]);
  if (!brandName && !genericName) return null;

  // Enrich CBER cell/gene therapies with the curated FDA approval date & class.
  const cgt = cgtData[of.application_number?.[0] || ''];

  const drugClass =
    cgt?.c ||
    cleanClass(of.pharm_class_epc?.[0]) ||
    cleanClass(of.pharm_class_moa?.[0]) ||
    titleCase(of.route?.[0]) ||
    undefined;

  const ema = lookupEma([of.generic_name?.[0], of.substance_name?.[0]], of.brand_name || [], of.substance_name?.length ? of.substance_name : [of.generic_name?.[0] || '']);

  return applyLabelQueueTo({
    id,
    brandName: brandName || 'Unknown',
    genericName: genericName || '—',
    applicationNumber: of.application_number?.[0],
    indication: cleanIndication(r.indications_and_usage?.[0]),
    drugClass,
    company: titleCase(of.manufacturer_name?.[0]) || '—',
    fdaApprovalDate: cgt ? cgt.d : 'N/A',
    emaApprovalDate: emaDateFor(ema),
    emaUrl: emaUrlFor(ema),
  }, of.application_number?.[0]);
};

// Search the SPL label endpoint as a fallback when Drugs@FDA has no match.
// This also covers DISEASE / INDICATION searches (e.g. "multiple myeloma"),
// which the Drugs@FDA endpoint can't match — only the label carries the
// indications_and_usage text. This mirrors the Europe tab, which already
// searches therapeutic area + indication.
const searchLabels = async (query: string): Promise<Drug[]> => {
  const q = query.trim();
  if (!q) return [];
  const fields = [
    'openfda.brand_name',
    'openfda.generic_name',
    'openfda.substance_name',
    'openfda.manufacturer_name',
    'openfda.pharm_class_epc',
    'indications_and_usage',
  ];
  const orClause = fields.map((f) => `${f}:"${q}"`).join(' ');
  // Fetch a wider slice so the branded-first sort + generic dedupe below has
  // material to work with, then cap the rendered list at 20.
  const params = new URLSearchParams({ search: `(${orClause})`, limit: '50' });

  const res = await fetch(`${LABEL_API}?${params.toString()}`);
  if (res.status === 404 || !res.ok) return [];

  const json = await res.json();
  const results: LabelResult[] = json.results || [];

  // A disease search returns mostly generic (ANDA) copies; the branded
  // originator (BLA/NDA) products are far more useful, so surface them first.
  const rank = (r: LabelResult): number => {
    const app = (r.openfda?.application_number?.[0] || '').toUpperCase();
    if (app.startsWith('BLA')) return 0;
    if (app.startsWith('NDA')) return 1;
    return 2; // ANDA / unknown
  };
  results.sort((a, b) => (rank(a) - rank(b)) || labelOrder(a, b));

  // Dedupe by active ingredient so a disease search doesn't return a dozen
  // identical generics; fall back to brand name when no ingredient is present.
  const seen = new Set<string>();
  const drugs: Drug[] = [];
  for (const r of results) {
    const of = r.openfda || {};
    const key = (
      of.generic_name?.[0] || of.substance_name?.[0] || of.brand_name?.[0] || ''
    ).toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const drug = mapLabelResult(r, drugs.length + 1);
    if (drug) drugs.push(drug);
    if (drugs.length >= 20) break;
  }
  return drugs;
};

const requestDrugs = async (search: string, sort?: string, limit = 30): Promise<Drug[]> => {
  const params = new URLSearchParams({ search });
  if (sort) params.set('sort', sort);
  params.set('limit', String(limit));

  const res = await fetch(`${DRUGSFDA_API}?${params.toString()}`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`openFDA request failed (${res.status}).`);

  const json = await res.json();
  const results: FdaResult[] = json.results || [];

  const seen = new Set<string>();
  const drugs: Drug[] = [];
  const appNos: (string | undefined)[] = [];
  for (const r of results) {
    const key = r.application_number || JSON.stringify(r.products?.[0]);
    if (seen.has(key)) continue;
    seen.add(key);
    const mapped = mapResult(r, drugs.length + 1);
    if (mapped) {
      drugs.push(mapped.drug);
      appNos.push(mapped.appNo);
    }
    if (drugs.length >= 20) break;
  }

  await enrichWithIndications(drugs, appNos);
  applyLabelQueue(drugs, appNos);
  await applyCuratedUsLabels(drugs);
  return drugs;
};

// Nightly list of original NDA/BLA approvals (us-recent.json, built by
// scripts/build-us-recent.py). openFDA cannot rank applications by their FIRST
// approval — its sort key is the latest submission of any kind, so the live
// query below surfaces old drugs with a recent labeling supplement (Verzenio
// 2017, Meloxicam 2006), and it needs pharm_class_epc, which openFDA adds weeks
// after approval. Starts empty; services/liveData.ts loads the snapshot.
type UsRecentItem = FdaResult & { orig: string; cls?: string };
let usRecent: UsRecentItem[] = [];
export const __setUsRecentData = (d: { items?: UsRecentItem[] }): void => {
  usRecent = d?.items || [];
  setFdaApplications('recent', usRecent.flatMap((r) => (r.products || []).map((p): [string | undefined, string | undefined] => [p.brand_name, r.application_number])));
};
/** Original approvals of the last year under this product name, one per application. */
export const recentUsApprovals = (brand: string): Array<{ d: string; app?: string }> =>
  usRecent
    .filter((r) => r.orig?.length === 8 && (r.products || []).some((p) => usNorm(p.brand_name) === usNorm(brand)))
    .map((r) => ({ d: r.orig.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'), app: r.application_number }));

const RECENT_LIMIT = 30;

// Brand-new drugs often have no label in openFDA yet; CDER's novel-approvals
// roster carries the FDA's own one-line indication for them.
const novelIndication = (brand: string): string | undefined => {
  const b = norm(brand);
  return allNovelApprovals().find((n) => norm(n.brandName) === b)?.indication || undefined;
};

const recentFromSnapshot = async (): Promise<{ drugs: Drug[]; usedCber: boolean; usedNovel: boolean }> => {
  const rows: { drug: Drug; app?: string; cber?: boolean; novel?: boolean }[] = [];
  for (const r of usRecent) {
    const mapped = mapResult(r, 0);
    if (!mapped) continue;
    mapped.drug.fdaApprovalDate = formatDate(r.orig);
    rows.push({ drug: mapped.drug, app: mapped.appNo });
  }
  // CBER cell & gene therapies are not in Drugs@FDA — add the curated ones
  // approved inside the same window.
  const oldest = rows.length ? rows[rows.length - 1].drug.fdaApprovalDate : '9999';
  for (const [bla, c] of Object.entries(cgtData)) {
    if (c.n && c.d >= oldest) rows.push({ drug: cgtToDrug(bla, c, 0), cber: true });
  }
  // CDER's novel-approvals roster is updated within days; Drugs@FDA can lag
  // a week or more. Novel drugs it does not list yet join from the roster.
  const have = new Set(rows.map((x) => norm(x.drug.brandName)));
  for (const n of allNovelApprovals()) {
    if (n.approvalDate < oldest || have.has(norm(n.brandName))) continue;
    // Same approval under another spelling? Drugs@FDA listed pritelivir as
    // "HOVILPR" (roster: Hovilpri, 2026-10-09) — one medicine, two cards. A
    // Drugs@FDA row with the same active ingredient and the same approval date
    // (±1 day) is that medicine: take the roster's spelling, keep the row.
    const twin = rows.find((x) => !x.novel && !x.cber && sameApproval(x.drug, n.genericName, n.approvalDate));
    if (twin) {
      twin.drug.brandName = n.brandName;
      if (!twin.drug.indication) { twin.drug.indication = n.indication; twin.drug.indicationSource = 'summary'; }
      have.add(norm(n.brandName));
      continue;
    }
    const ema = lookupEma([n.genericName], [n.brandName], [n.genericName]);
    rows.push({
      novel: true,
      drug: {
        id: 0, brandName: n.brandName, genericName: n.genericName, indication: n.indication, indicationSource: 'summary',
        company: '—', fdaApprovalDate: n.approvalDate, emaApprovalDate: emaDateFor(ema), emaUrl: emaUrlFor(ema),
      },
    });
  }
  const top = rows
    .sort((a, b) => b.drug.fdaApprovalDate.localeCompare(a.drug.fdaApprovalDate))
    .slice(0, RECENT_LIMIT);
  const drugs = top.map((x, i) => ({ ...x.drug, id: i + 1 }));
  const apps = top.map((x) => x.app);
  await enrichWithIndications(drugs, apps);
  for (const d of drugs) {
    if (d.indication) continue;
    const ind = novelIndication(d.brandName);
    if (ind) { d.indication = ind; d.indicationSource = 'summary'; }
  }
  // Verified official label text replaces a summary; every tracked product
  // gets its hand-over state (label pending / found / verified).
  applyLabelQueue(drugs, apps);
  return { drugs, usedCber: top.some((x) => x.cber), usedNovel: top.some((x) => x.novel) };
};

/** Default view: the most recent original FDA approvals (new NDAs/BLAs + CBER cell & gene therapies). */
export const fetchRecentDrugApprovals = async (): Promise<DrugDataResponse> => {
  if (usRecent.length) {
    const { drugs, usedCber, usedNovel } = await recentFromSnapshot();
    await applyCuratedUsLabels(drugs);
    const sources = buildSources(drugs, false, usedCber);
    if (usedNovel) sources.splice(1, 0, NOVEL_SOURCE);
    return { drugs, sources };
  }
  // No snapshot (e.g. a cached release from before it existed): live query.
  try {
    const search =
      'openfda.product_type:"HUMAN PRESCRIPTION DRUG"' +
      ' AND _exists_:openfda.pharm_class_epc' +
      ' AND submissions.submission_type:ORIG' +
      ' AND submissions.submission_status:AP';
    const drugs = await requestDrugs(search, 'submissions.submission_status_date:desc');
    return { drugs, sources: buildSources(drugs) };
  } catch (error) {
    console.error('Error fetching recent FDA approvals:', error);
    throw new Error('Failed to load FDA approvals. Please check your connection and try again.');
  }
};

// --- CBER snapshot search -----------------------------------------------------
// The curated cell & gene therapy list (cgt-products.json) is searched directly,
// so a product surfaces even when neither Drugs@FDA nor the label endpoint has
// a record for it. Matches brand, generic, manufacturer, class and indication.
const norm = (t: string): string =>
  t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Active-ingredient key for matching one approval across sources: lower-case,
// salt/ester words and "and" dropped (mirrors inn_key() in
// scripts/label-reconciliation.py). A misspelt ingredient stays different.
const innKey = (t?: string): string =>
  norm(t || '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(and|hydrochloride|hcl|sodium|potassium|calcium|acetate|sulfate|sulphate|mesylate|maleate|tartrate|citrate|phosphate|succinate|fumarate|besylate|tosylate|bromide|chloride|dihydrate|monohydrate|anhydrous)\b/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');

const sameApproval = (d: Drug, inn: string, date: string): boolean => {
  const a = innKey(d.genericName), b = innKey(inn);
  if (!a || a !== b || !/^\d{4}-\d{2}-\d{2}$/.test(d.fdaApprovalDate)) return false;
  const diff = Math.abs(Date.parse(d.fdaApprovalDate) - Date.parse(date));
  return diff <= 864e5;
};

const cgtToDrug = (bla: string, r: CgtRec, id: number): Drug => {
  const ema = lookupEma([r.g], [r.n]);
  // Curated CBER rows carry a summary; a verified label in the queue replaces it
  // (search results and the CGT chip come through here, not through the list).
  return applyLabelQueueTo({
    id,
    brandName: r.n || bla,
    genericName: r.g || '—',
    indication: r.i || '',
    indicationSource: 'summary',
    drugClass: r.c,
    company: r.m || '—',
    fdaApprovalDate: r.d,
    emaApprovalDate: emaDateFor(ema),
    emaUrl: emaUrlFor(ema),
  }, bla);
};

const searchCgtSnapshot = (query: string): Drug[] => {
  const q = norm(query.trim());
  if (q.length < 3) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const hits = Object.entries(cgtData)
    .filter(([bla, r]) => {
      if (!r.n) return false; // legacy snapshot without names
      const hay = norm(`${r.n} ${r.g || ''} ${r.m || ''} ${r.c} ${r.i || ''} ${bla}`);
      return terms.every((t) => hay.includes(t));
    })
    .sort((a, b) => b[1].d.localeCompare(a[1].d)); // newest approval first
  return hits.map(([bla, r], i) => cgtToDrug(bla, r, i + 1));
};

// Append snapshot products that the API results don't already contain
// (same brand or same generic name), renumbering ids so keys stay unique.
const mergeCgt = (drugs: Drug[], query: string): { drugs: Drug[]; added: boolean } => {
  const extra = searchCgtSnapshot(query);
  if (!extra.length) return { drugs, added: false };
  const seen = new Set<string>();
  drugs.forEach((d) => { seen.add(norm(d.brandName)); seen.add(norm(d.genericName)); });
  const fresh = extra.filter((d) => !seen.has(norm(d.brandName)) && !seen.has(norm(d.genericName)));
  if (!fresh.length) return { drugs, added: false };
  const merged = [...drugs, ...fresh].map((d, i) => ({ ...d, id: i + 1 }));
  return { drugs: merged, added: true };
};

const is351kQuery = (q: string): boolean =>
  /351\s*\(?k\)?|biosimilar/i.test(q);

// The "Generic" US chip: ANDA applications are the US generic-drug approvals.
const isGenericQuery = (q: string): boolean => /^generics?$/i.test(q.trim());

// The "Cell & gene therapy" US chip, plus the EU vocabulary a European reader
// would type (ATMP, advanced therapy): the FDA has no such class in Drugs@FDA,
// so these list the curated CBER snapshot in full, newest approval first.
const isCgtQuery = (q: string): boolean =>
  /^(?:cell(?:ular)?s?\s*(?:&|and|\+)\s*gene\s*therap(?:y|ies)|gene\s*(?:&|and)\s*cell\s*therap(?:y|ies)|cgt|cber|atmps?|advanced[\s-]*therap(?:y|ies)(?:\s*medicinal\s*products?)?)$/i.test(q.trim());
const allCgtProducts = (): Drug[] =>
  Object.entries(cgtData)
    .filter(([, r]) => !!r.n)
    .sort((a, b) => b[1].d.localeCompare(a[1].d))
    .map(([bla, r], i) => cgtToDrug(bla, r, i + 1));

/** Search by brand, generic/ingredient, sponsor, class — or list 351(k) biosimilars. */
export const searchDrugDatabase = async (query: string): Promise<DrugDataResponse> => {
  const q = query.trim();
  if (!q) return { drugs: [], sources: [] };

  // All FDA-approved cellular & gene therapy products (CBER list), offline.
  if (isCgtQuery(q)) {
    const drugs = allCgtProducts();
    const hasEma = drugs.some((d) => d.emaApprovalDate && d.emaApprovalDate !== 'Not in EMA');
    return { drugs, sources: drugs.length ? [CBER_SOURCE, ...(hasEma ? [EMA_SOURCE] : [])] : [] };
  }

  try {
    let search: string;
    if (is351kQuery(q)) {
      // All FDA-approved 351(k) biosimilars (pending applications are not
      // published by the FDA, so only approved biosimilars are available).
      search = 'submissions.submission_class_code:BIOSIMILAR AND submissions.submission_status:AP';
    } else if (isGenericQuery(q)) {
      // US generic-drug approvals = ANDA applications, most recently approved first.
      search = 'application_number:ANDA* AND submissions.submission_status:AP';
    } else {
      // products.brand_name: Drugs@FDA's own product names — openfda.* is filled
      // only once openFDA has harmonised the application's label (Wegovy has none),
      // and without it the search fell through to a repackager's label record.
      const fields = [
        'openfda.brand_name',
        'products.brand_name',
        'openfda.generic_name',
        'openfda.substance_name',
        'sponsor_name',
        'openfda.pharm_class_epc',
      ];
      const orClause = fields.map((f) => `${f}:"${q}"`).join(' ');
      search = `(${orClause}) AND submissions.submission_status:AP`;
    }
    const special = is351kQuery(q) || isGenericQuery(q);
    const drugs = await requestDrugs(search, 'submissions.submission_status_date:desc');
    if (drugs.length > 0) {
      if (special) return { drugs, sources: buildSources(drugs) };
      const m = mergeCgt(drugs, q);
      return { drugs: m.drugs, sources: buildSources(m.drugs, false, m.added) };
    }

    // Drugs@FDA covers CDER products; CBER cell & gene therapies and some other
    // biologics (Casgevy, CAR-T, etc.) only appear in the SPL label endpoint.
    // Fall back to it, then top up from the curated CBER snapshot so products
    // without any openFDA record still surface.
    if (!special) {
      const labelDrugs = await searchLabels(q);
      await applyCuratedUsLabels(labelDrugs);
      const m = mergeCgt(labelDrugs, q);
      return { drugs: m.drugs, sources: buildSources(m.drugs, labelDrugs.length > 0, m.added) };
    }
    return { drugs, sources: buildSources(drugs) };
  } catch (error) {
    console.error('Error searching FDA data:', error);
    throw new Error(`Failed to search for "${query}". Please try again.`);
  }
};
