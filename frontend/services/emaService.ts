import { EmaData, EmaMedicine, EmaPipelineItem, EmaGoneItem, DrugDetailData, EmaFlags } from '../types';
import { usApprovalFor } from './usApproval';
import { euLabelFields } from './labelQueue';
import { __setEuOutlook } from './euOutlook';
import { __setEuRegister } from './euRegister';

/**
 * European medicines service — the EU-first counterpart to fdaService.
 *
 * All data comes from a bundled snapshot of the EMA's official "Download
 * medicine data" report (EMA has no live, CORS-friendly query API). It answers
 * the two questions an EMA committee member cares about most:
 *
 *   • What has just been authorised in the EU?  -> recentApprovals()
 *   • What marketing authorisation is expected?  -> pipeline() (CHMP opinion
 *     adopted, European Commission decision pending ≈67 days out)
 *
 * Search spans drug name, INN/substance, therapeutic area, indication and ATC
 * code, so "by disease" and "by drug" both work. Regenerate the snapshot with
 * scripts/build-ema-data.py.
 */

// Starts empty; services/liveData.ts loads the shipped snapshot (public/data/)
// at startup and swaps it in, then overrides with the live copy when online.
let data: EmaData = { generated: '', byInn: {}, authorised: [], pipeline: [], gone: [] };

// Swap in a fresher snapshot fetched at runtime (see services/liveData.ts).
export const __setEmaData = (d: EmaData): void => { data = d; __setEuOutlook(d); __setEuRegister(d); };

export const emaGeneratedDate = (): string => data.generated;

/** True once an EU catalogue has been applied. An empty list before that is
 *  "still loading" (or "unavailable"), never "no authorised medicines". */
export const emaCatalogueLoaded = (): boolean => (data.authorised?.length || 0) > 0;

// CHMP opinion -> European Commission decision is ~67 days by law.
const EC_DECISION_LAG_DAYS = 67;

export const estimatedDecisionDate = (opinionISO: string): string => {
  const d = new Date(opinionISO);
  if (isNaN(d.getTime())) return '';
  d.setDate(d.getDate() + EC_DECISION_LAG_DAYS);
  return d.toISOString().slice(0, 10);
};

export type EmaFilter = 'all' | 'atmp' | 'orphan' | 'prime' | 'gen';

const matchesFilter = (m: EmaFlags, f: EmaFilter): boolean => {
  switch (f) {
    case 'atmp': return m.atmp;
    case 'orphan': return m.orphan;
    case 'prime': return m.prime;
    case 'gen': return m.gen;
    default: return true;
  }
};

// Normalise British/American medical spelling so "coeliac"/"celiac",
// "anaemia"/"anemia", "tumour"/"tumor", "paediatric"/"pediatric" all match.
// Applied to BOTH the query and the searched text, so either spelling works.
const normalise = (s: string): string =>
  s
    .toLowerCase()
    .replace(/æ/g, 'ae')      // æ ligature
    .replace(/oe/g, 'e')      // coeliac->celiac, oedema->edema, oesophag->esophag, foetal->fetal
    .replace(/ae/g, 'e')      // anaemia->anemia, haem->hem, leukaemia->leukemia, paediatric->pediatric
    .replace(/our/g, 'or')    // tumour->tumor, colour->color
    .replace(/\bcar[\s-]?t\b/g, 'chimericantigenreceptort')  // CAR-T / CAR T -> one distinctive token (plain 'cart' would match 'cartilage')
    .replace(/[^a-z0-9]+/g, ' ') // punctuation/hyphens -> space
    .trim();

// Generic filler words that shouldn't be required for a match — so
// "sickle cell disease" matches a record that only says "sickle cell".
const STOPWORDS = new Set([
  'disease', 'diseases', 'disorder', 'disorders', 'syndrome', 'syndromes',
  'the', 'of', 'and', 'in', 'a', 'an', 'for', 'with', 'to', 'type',
]);

// Significant search terms from a free-text query (normalised, filler removed).
export const queryTerms = (q: string): string[] => {
  const all = normalise(q).split(' ').filter(Boolean);
  const core = all.filter((t) => !STOPWORDS.has(t));
  return core.length ? core : all; // if the user typed only filler, keep it
};

// Lay term -> EMA/MeSH equivalents. The EMA catalogue uses MeSH wording
// ("Breast Neoplasms", "Carcinoma, Non-Small-Cell Lung"), so a clinician typing
// "breast cancer" would otherwise miss everything. Values are already in the
// normalise() form. A query term matches if IT or any synonym is present.
const SYNONYMS: Record<string, string[]> = {
  carcinoma: ['cancer', 'neoplasm', 'neoplasms'],
  neoplasm: ['cancer', 'carcinoma'],
  tumor: ['neoplasm', 'neoplasms', 'cancer'], // 'tumour' -> 'tumor' via normalise
  // Broad therapeutic-area chips (Europe tab). Each expands a single category
  // word to the MeSH/EMA disease terms that actually appear in the catalogue,
  // so tapping e.g. "Hematology" surfaces leukaemia/lymphoma/anaemia records
  // even though none of them literally says "hematology".
  cancer: ['neoplasm', 'neoplasms', 'carcinoma', 'carcinomas', 'tumor', 'melanoma', 'sarcoma', 'lymphoma', 'leukemia', 'myeloma', 'oncology'],
  hematology: ['leukemia', 'lymphoma', 'myeloma', 'anemia', 'hemophilia', 'thrombocyt', 'myelodysplastic', 'myelofibrosis', 'hematopoietic', 'sickle cell', 'neutropenia', 'coagulation', 'thalassemia', 'polycythemia'],
  cardiovascular: ['hypertension', 'myocardial', 'heart failure', 'cardiac', 'coronary', 'atrial fibrillation', 'thromboembolism', 'thrombosis', 'arrhythmia', 'angina', 'dyslipid', 'cholesterol', 'stroke', 'venous', 'embolism', 'hyperlipid'],
  respiratory: ['asthma', 'copd', 'pulmonary', 'chronic obstructive', 'respiratory', 'cystic fibrosis', 'bronchi', 'pneumon'],
  metabolic: ['diabetes', 'metabolism', 'lipoprotein', 'phenylketonuria', 'gaucher', 'fabry', 'pompe', 'mucopolysaccharid', 'hyperlipid', 'cholesterol', 'obesity', 'hyperuricemia', 'amyloidosis', 'porphyria', 'hypophosphat'],
  infectious: ['infection', 'hiv', 'hepatitis', 'viral', 'bacterial', 'antibiotic', 'antiviral', 'influenza', 'tuberculosis', 'sepsis', 'fungal', 'malaria', 'covid'],
  autoimmune: ['rheumatoid', 'psoriasis', 'psoriatic', 'crohn', 'colitis', 'lupus', 'sclerosis', 'spondylitis', 'vasculitis', 'myasthenia'],
  degenerative: ['degeneration', 'parkinson', 'alzheimer', 'neurodegenerat', 'sclerosis', 'dementia', 'huntington', 'muscular atrophy'],
  ophthalmology: ['macular', 'retina', 'retinopathy', 'glaucoma', 'ocular', 'uveitis', 'keratitis', 'dry eye', 'neovascular', 'ophthalm'],
  genetic: ['inborn', 'hereditary', 'muscular atrophy', 'hemophilia', 'cystic fibrosis', 'duchenne', 'congenital', 'gene therap', 'spinal muscular'],
};

const hasTerm = (hay: string, term: string): boolean =>
  hay.includes(term) || (SYNONYMS[term]?.some((s) => hay.includes(s)) ?? false);

// Free-text match across name, INN, substance, therapeutic area, indication, ATC.
const matchesQuery = (m: EmaMedicine | EmaPipelineItem | EmaGoneItem, q: string): boolean => {
  if (!q) return true;
  const cls = (m as { cls?: string }).cls || '';
  // ATMPs are searchable by category: 'ATMP', 'advanced therapy', 'gene therapy', 'CAR-T', 'cell therapy', 'tissue engineered'…
  const hay = normalise(`${m.n} ${m.inn} ${m.sub} ${m.area} ${m.ind} ${m.atc}${m.atmp ? ` advanced therapy medicinal product ATMP ${cls}` : ''}`);
  const terms = queryTerms(q);
  // A hyphenated name such as "PD-L1", "PD-1" or "IL-17" normalises to short
  // fragments ("pd", "l1") that would match inside unrelated words (PDGFR …):
  // when every fragment is short, the whole phrase must occur; a short fragment
  // among longer terms must match as a whole word.
  if (terms.length > 1 && terms.every((t) => t.length <= 3)) return hay.includes(normalise(q));
  return terms.every((term) => hasTerm(hay, term) && (term.length > 2 || new RegExp(`\\b${term}\\b`).test(hay)));
};

// A medicine whose own name or INN IS the query goes first (a search for
// "pembrolizumab" opens on Keytruda, not on medicines that merely name it as a
// combination partner); everything else keeps its date order.
const exactFirst = <T extends { n: string; inn: string; sub: string }>(list: T[], query: string): T[] => {
  const q = normalise(query);
  if (!q) return list;
  const isExact = (m: T) =>
    [m.n, m.n.replace(/\s*\(.*\)\s*$/, ''), m.inn, m.sub].some((s) => !!s && normalise(s) === q);
  return [...list.filter(isExact), ...list.filter((m) => !isExact(m))];
};

/** Most recently authorised EU medicines, newest first (exact name/INN hits on top). */
export const recentApprovals = (
  query = '',
  filter: EmaFilter = 'all',
  limit = 60
): EmaMedicine[] =>
  exactFirst(
    data.authorised.filter((m) => matchesFilter(m, filter) && matchesQuery(m, query)),
    query
  ).slice(0, limit);

/**
 * The distinct medicines behind a result list, for an "all EU medicines for
 * this disease" comparison: generics, biosimilars and diagnostics dropped, and
 * duplicate marketing authorisations (same substance, same company — Januvia /
 * Xelevia / Tesavel) collapsed to the first-authorised brand.
 */
export const distinctMedicines = (list: EmaMedicine[], phrases: string[] = []): EmaMedicine[] => {
  // The free-text search only needs every word somewhere ("pulmonary" …
  // "cystic fibrosis" matches "pulmonary fibrosis"); a disease comparison
  // needs the disease named as a phrase in the therapeutic area or indication.
  const wanted = phrases.map((p) => ` ${normalise(p)} `).filter((p) => p.trim().length > 2);
  const names = (m: EmaMedicine) => ` ${normalise(`${m.area} ${m.ind}`)} `;
  if (wanted.length) list = list.filter((m) => { const h = names(m); return wanted.some((p) => h.includes(p)); });
  const holderKey = (h: string) => normalise(h || '').split(' ')[0] || '';
  const seen = new Map<string, EmaMedicine>();
  for (const m of list) {
    if (m.gen || m.bio || /for diagnostic use only/i.test(m.ind || '')) continue;
    const key = `${normalise(m.inn || m.sub)}|${holderKey(m.holder || '')}`;
    const prev = seen.get(key);
    if (!prev || m.d < prev.d) seen.set(key, m);
  }
  const keep = new Set(seen.values());
  return list.filter((m) => keep.has(m));
};

/** Medicines with a CHMP opinion adopted, awaiting the EC decision. */
export const pipeline = (query = '', filter: EmaFilter = 'all'): EmaPipelineItem[] =>
  data.pipeline.filter((m) => matchesFilter(m, filter) && matchesQuery(m, query));

/** Medicines no longer authorised (or never authorised): withdrawn, expired,
 *  lapsed, revoked, suspended, refused, application withdrawn. Newest event first. */
export const withdrawn = (query = '', filter: EmaFilter = 'all', limit = 80): EmaGoneItem[] =>
  exactFirst(
    (data.gone || []).filter((m) => matchesFilter(m, filter) && matchesQuery(m, query)),
    query
  ).slice(0, limit);

/** Total number of no-longer-authorised medicines in the snapshot (unfiltered). */
export const withdrawnCount = (): number => (data.gone || []).length;

/** Count of medicines authorised strictly after the given ISO date (for "new since last visit"). */
export const countSince = (sinceISO: string): number =>
  data.authorised.filter((m) => m.d > sinceISO).length;

/** Human-readable therapeutic areas: split the ';'-delimited MeSH string. */
export const splitAreas = (area: string): string[] =>
  area.split(';').map((a) => a.trim()).filter(Boolean);

/** EMA's table cell can leave out age limits, prior therapies or combinations the opinion requires. */
const ABBREVIATED =
  'Abbreviated EMA catalogue summary — age limits, prior therapies or other conditions may be missing.';

const flagsOf = (m: EmaFlags): EmaFlags => ({
  atmp: m.atmp, orphan: m.orphan, prime: m.prime, cond: m.cond,
  exc: m.exc, acc: m.acc, bio: m.bio, gen: m.gen, dev: m.dev,
});

const fmtDate = (iso: string): string => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

/**
 * Map an authorised EU medicine into the shared DrugDetail sheet shape. The FDA
 * side (approvalDate) comes from the offline US snapshots — see usApproval.ts.
 */
export const approvalToDetail = (m: EmaMedicine): DrugDetailData => ({
  brandName: m.n,
  genericName: m.inn || m.sub || '—',
  approvalDate: usApprovalFor(m.n, m.inn || m.sub),
  indication: m.ind || undefined,
  company: m.holder || undefined,
  emaApprovalDate: m.d,
  emaUrl: m.url || undefined,
  badge: m.atmp ? (m.cls ? `ATMP · ${m.cls}` : 'Advanced therapy (ATMP)') : undefined,
  therapeuticArea: m.area || undefined,
  emaFlags: flagsOf(m),
  statusNote: m.condFull ? `Conditional MA converted to full MA ${m.condFull}` : undefined,
  sourceNote: m.ec === 'register'
    ? 'Commission decision date from the EU Union Register — EMA\'s product record still shows the CHMP opinion'
    : undefined,
  indicationNote: m.indSrc === 'smpc'
    ? `Wording of SmPC section 4.1${m.indRet ? `, text retrieved ${fmtDate(m.indRet)}` : ''}`
    : m.indSrc === 'opinion'
      ? `Wording of the CHMP opinion${m.op ? ` of ${fmtDate(m.op)}` : ''}${m.indRet ? `, retrieved ${fmtDate(m.indRet)}` : ''} — the SmPC is not in the app yet`
      : `Wording of EMA\'s medicine table${data.generated ? ` of ${fmtDate(data.generated)}` : ''}`,
  indicationAbbreviated: !m.indSrc && m.ind ? ABBREVIATED : undefined,
  indicationConflict: m.indT?.length
    ? `EMA\'s medicine table${data.generated ? ` of ${fmtDate(data.generated)}` : ''} states different age limits (“${m.indT.join('”, “')}”). The SmPC wording above is the authoritative text; check the current SmPC via the EMA link.`
    : undefined,
  // Recently authorised: where the hand-over from authorisation to the
  // published SmPC stands (pending-labels.json). Nothing for older medicines.
  ...euLabelFields(m.num),
});

/** Map a no-longer-authorised medicine into the shared DrugDetail sheet shape. */
export const goneToDetail = (m: EmaGoneItem): DrugDetailData => ({
  brandName: m.n,
  genericName: m.inn || m.sub || '—',
  approvalDate: usApprovalFor(m.n, m.inn || m.sub),
  indication: m.ind || undefined,
  company: m.holder || undefined,
  emaApprovalDate: m.d || 'Never authorised',
  emaUrl: m.url || undefined,
  badge: `EU: ${m.st}`,
  therapeuticArea: m.area || undefined,
  emaFlags: flagsOf(m),
  opinionDate: m.op,
  // Refused, negative opinion, application withdrawn: what the company asked for,
  // never an approved use.
  indicationLabel: m.d || !/refused|negative|application|rolling/i.test(m.st) ? undefined : 'Indication applied for — never authorised in the EU',
  statusNote: `${m.st}${m.e ? (m.ex ? ' (last EC decision) ' : ' ') + m.e : ''}`,
});

/** Map a positive-opinion medicine into the shared DrugDetail sheet shape. */
export const pipelineToDetail = (m: EmaPipelineItem): DrugDetailData => ({
  brandName: m.n,
  genericName: m.inn || m.sub || '—',
  approvalDate: usApprovalFor(m.n, m.inn || m.sub),
  indication: m.ind || undefined,
  company: m.holder || undefined,
  emaApprovalDate: m.outcome === 'unknown' ? 'CHMP opinion adopted' : 'MA expected',
  emaUrl: m.url || undefined,
  badge: m.outcome === 'unknown' ? 'CHMP opinion adopted — outcome not recorded' : m.reexam ? 'Positive CHMP opinion — re-examination' : 'Positive CHMP opinion — EC decision pending',
  therapeuticArea: m.area || undefined,
  emaFlags: flagsOf(m),
  opinionDate: m.op,
  // Nothing is approved yet: never present this wording as label text.
  indicationLabel: 'Proposed indication',
  indicationNote: m.indSrc === 'opinion'
    ? `Full wording of the CHMP opinion of ${fmtDate(m.op)} (EMA${m.indRet ? `, retrieved ${fmtDate(m.indRet)}` : ''}). Not approved label text.`
    : undefined,
  indicationAbbreviated: m.indSrc !== 'opinion' && m.ind ? ABBREVIATED : undefined,
  // Only a POSITIVE opinion supports an expected authorisation; the date is an
  // estimate (opinion + 67 days), not an official timetable.
  expectedDecision: m.outcome === 'unknown' ? undefined : estimatedDecisionDate(m.op),
  ...euLabelFields(m.num),
});
