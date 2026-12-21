import type { DrugDetailData, EmaData, EmaFlags } from '../types';

/**
 * What the EU has done with a medicine that has NO EU authorisation — for the
 * US side of the app (Novel list, US approvals). "Not in EMA" alone hid that
 * Pimjetmi, approved by the FDA in November 2026, was refused by the CHMP in
 * December, and that six other US novel drugs had an EU decision pending.
 *
 * Matched by product name, else by the complete substance set — then the EU
 * product is named, because it may be a different one. Says nothing when an
 * authorised EU product has the name or the substance (that has its own date),
 * and never matches a biosimilar or generic by substance.
 */

// 'Bictegravir Sodium' → 'bictegravir', 'tenofovir disoproxil fumarate' →
// 'tenofovir disoproxil': salt / hydrate words differ between FDA and EMA.
const SALT_WORDS = /\b(?:sodium|disodium|potassium|dipotassium|calcium|magnesium|zinc|hydrochloride|dihydrochloride|hcl|hydrobromide|fumarate|hemifumarate|maleate|mesylate|mesilate|dimesylate|besylate|besilate|tosylate|tartrate|bitartrate|succinate|citrate|sulfate|sulphate|phosphate|acetate|bromide|chloride|lauryl ?sulfate|laurylsulfate|monohydrate|dihydrate|trihydrate|sesquihydrate|hydrate|anhydrous)\b/g;
export const substanceKey = (name: string): string =>
  name.toLowerCase().replace(SALT_WORDS, ' ').replace(/[^a-z0-9-]+/g, ' ').trim().replace(/\s+/g, ' ');

// "ianalumab-bdux" → "ianalumab": the FDA's four-letter suffix for biologics.
const setKey = (inn: string | undefined): string =>
  [...new Set((inn || '').split(/;|,|\s+and\s+/i).map((s) => substanceKey(s).replace(/-[a-z]{4}$/, '')).filter(Boolean))].sort().join('+');

export interface EuOutlook { state: 'pending' | 'no'; text: string; date?: string; url?: string }

type Rec = Partial<EmaFlags> & { n: string; inn?: string; op?: string; e?: string; st?: string; outcome?: string; url?: string };
// Outcomes of an application. An authorisation that was later withdrawn or
// lapsed is only told for the product itself, not for its substance.
const APPLICATION_OUTCOME = /refused|negative|application withdrawn|rolling/i;

let taken = { names: new Set<string>(), substances: new Set<string>() };
let open: { rec: Rec; pending: boolean }[] = [];

/** Called with every EU snapshot (services/emaService.ts). */
export const __setEuOutlook = (d: Pick<EmaData, 'authorised' | 'pipeline' | 'gone'>): void => {
  const auth = (d.authorised || []) as Rec[];
  taken = { names: new Set(auth.map((m) => m.n.toLowerCase())), substances: new Set(auth.map((m) => setKey(m.inn))) };
  open = [
    ...((d.pipeline || []) as Rec[]).map((rec) => ({ rec, pending: true })),
    ...((d.gone || []) as Rec[]).map((rec) => ({ rec, pending: false })),
  ];
};

export const euOutlookFor = (brand?: string, generic?: string): EuOutlook | undefined => {
  const name = (brand || '').trim().toLowerCase();
  const key = setKey(generic && generic !== '—' ? generic : '');
  if (name && taken.names.has(name)) return undefined;
  const when = (x: { rec: Rec; pending: boolean }) => (x.pending ? x.rec.op : x.rec.e || x.rec.op) || '';
  const newest = (l: typeof open) => [...l].sort((a, b) => when(b).localeCompare(when(a)))[0];
  const own = newest(open.filter((x) => name && x.rec.n.toLowerCase() === name && (!key || setKey(x.rec.inn) === key)));
  const hit = own || (key && !taken.substances.has(key)
    ? newest(open.filter((x) => !x.rec.bio && !x.rec.gen && setKey(x.rec.inn) === key && (x.pending || APPLICATION_OUTCOME.test(x.rec.st || ''))))
    : undefined);
  if (!hit) return undefined;
  const { rec, pending } = hit;
  const text = pending
    ? rec.outcome === 'unknown' ? 'CHMP opinion adopted — outcome not recorded' : 'Positive CHMP opinion — EU decision pending'
    : rec.st || 'Not authorised';
  return { state: pending ? 'pending' : 'no', text: own ? text : `${text} (same substance, as ${rec.n})`, date: when(hit) || undefined, url: rec.url || undefined };
};

/** For a detail sheet: only where the sheet itself states no EU status. */
export const euOutlookOf = (d: DrugDetailData): EuOutlook | undefined =>
  d.statusNote || d.expectedDecision || (d.emaApprovalDate && d.emaApprovalDate !== 'Not in EMA') ? undefined : euOutlookFor(d.brandName, d.genericName);
