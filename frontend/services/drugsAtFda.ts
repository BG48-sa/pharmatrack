/**
 * Links to a product's own FDA page.
 *
 * Until December 2026 the app linked to Drugs@FDA's name search
 * (…/daf/index.cfm?event=BasicSearch.process&searchTerm=<brand>). FDA now accepts
 * that search only from its own form: every such link ends on "Unexpected error"
 * — with HTTP 200, so a status check does not notice. The application overview
 * (event=overview.process&ApplNo=…) works, and the app's data names the
 * application number of practically every US product it shows:
 *   • the Drugs@FDA / label record itself   (passed in as `app`)
 *   • us-recent.json, pending-labels.json, cgt-products.json, uspi-index.json
 * Without a number the link opens Drugs@FDA's search page and says so — never a
 * link that looks specific and is not.
 *
 * CBER's cell & gene therapies are not in Drugs@FDA: they link to CBER's list.
 */
const DAF = 'https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm';
const CBER_LIST =
  'https://www.fda.gov/vaccines-blood-biologics/cellular-gene-therapy-products/approved-cellular-and-gene-therapy-products';

type Source = 'cgt' | 'recent' | 'queue' | 'labels';
// Looked up in this order: the CBER list decides first, the weekly label index last.
const ORDER: Source[] = ['cgt', 'recent', 'queue', 'labels'];
const maps: Partial<Record<Source, Map<string, string>>> = {};

const norm = (t?: string | null): string =>
  (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** Register brand → application number pairs of one data file (replaces that file's earlier pairs). */
export const setFdaApplications = (source: Source, pairs: Array<[string | null | undefined, string | null | undefined]>): void => {
  const m = new Map<string, string>();
  for (const [brand, app] of pairs) {
    const b = norm(brand);
    if (b && app && /^(NDA|BLA|ANDA)\d{5,6}$/i.test(app) && !m.has(b)) m.set(b, app.toUpperCase());
  }
  maps[source] = m;
};

export interface FdaLink { url: string; label: string; app?: string }

/** The FDA page of a US product, by application number where known. */
export const fdaLinkFor = (brand: string, app?: string): FdaLink => {
  const b = norm(brand);
  if (maps.cgt?.has(b)) return { url: CBER_LIST, label: 'View FDA\u2019s cell & gene therapy list', app: maps.cgt.get(b) };
  const known = app || ORDER.map((s) => maps[s]?.get(b)).find(Boolean);
  const digits = known?.match(/\d{5,6}$/)?.[0];
  if (digits) return { url: `${DAF}?event=overview.process&ApplNo=${digits.padStart(6, '0')}`, label: 'View on Drugs@FDA', app: known };
  return { url: DAF, label: 'Search Drugs@FDA by name' };
};
