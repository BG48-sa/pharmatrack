/**
 * US (FDA) status of a medicine — one answer for the detail header, the access
 * ladder, the compare cards, the share text, the PDF and the Drugs@FDA link.
 *
 * Until 28.12.2026 the wording looked only at the approval DATE, which the app
 * holds for CBER products and CDER's recent novel approvals. Older products
 * (Tecvayli, BLA761291) therefore read "No FDA record in app data" beside a link
 * to their own FDA application and a comparison with their own US label. The US
 * label index names the application of every SAME-PRODUCT label (`match: 'brand'`,
 * including the ones sold under another US name: Forxiga = Farxiga). It holds no
 * approval date, so the date is reported as missing — never derived from the label.
 *
 * A same-substance label is another product and proves nothing here; nor does a
 * same-product label without an application number (Gohibic: emergency use only).
 *
 * Imports nothing: the snapshots are passed in (services/usApproval.ts).
 */
/** 'related' = the US label found is that of a product with an added name part (Xigduo → XIGDUO XR):
 *  another formulation is possible, so it is not reported as an approval of this medicine. */
export type UsApprovalState = 'approved' | 'undated' | 'related' | 'substance' | 'none';

export interface UsStatus {
  state: UsApprovalState;
  text: string;
  /** Formatted approval date, for 'approved'. */
  date?: string;
  /** Application number (NDA/BLA/ANDA), where the app holds it. */
  app?: string;
  /** Explanation shown under the status. */
  note?: string;
}

export interface UsStatusInput {
  brandName: string;
  approvalDate?: string;
  emaUrl?: string;
  applicationNumber?: string;
}

/** What the date snapshots know about a US product name. */
export interface UsDateSource {
  /** First approval (CBER list, CDER novel rosters). */
  first: (usBrand: string) => string | undefined;
  /** Original approval of each application of the last year (us-recent.json). */
  recent: (usBrand: string) => Array<{ d: string; app?: string }>;
}

/** Why an FDA record can be missing here (shown under a 'none' row). */
export const US_COVERAGE_NOTE =
  'The app’s FDA data covers CBER cell & gene therapies, CDER’s recent approvals and the US labels it holds; for other products, check Drugs@FDA.';
const UNDATED_NOTE = 'Known from the product’s US label. The app holds no approval date for it; see Drugs@FDA.';
const RELATED_NOTE = 'The US product carries an additional name part and may be another formulation. DrugRadar has not established that it is the same product; compare the two labels.';
const NO_APPLICATION_NOTE =
  'A US label with this name exists, but it names no FDA approval application (NDA/BLA) — for example a product under emergency use authorisation.';

export const usNorm = (t?: string | null): string =>
  (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
/** "Skytrofa (previously Lonapegsomatropin …)" / slug "skytrofa-previously-…" → "skytrofa". */
const currentName = (t: string): string => usNorm(t).replace(/ previously .*$/, '');
const isApplication = (app?: string | null): app is string => /^(NDA|BLA|ANDA)\d{5,6}$/i.test(app || '');

// FDA's four-letter biologic suffix ("POMBILITI ATGA": also in the generic name, or
// three consonants in a row, which no word like Plus or Mini has: "PADCEV EJFV"), a strength with its unit or ratio, the name of the pen.
const tidyUsName = (brand: string, usGeneric?: string | null): string => {
  let t = brand.trim().replace(/\s+\d[\d.,]*\s*(?:\/\s*\d[\d.,]*|mg|mcg|g|ml|units?|%)(?:\/ml)?$/i, '').replace(/\s+(?:KwikPen|FlexPen|FlexTouch|SoloStar)$/i, '');
  const suffix = /\s([a-z]{4})$/i.exec(t)?.[1].toLowerCase();
  if (suffix && ((usGeneric || '').toLowerCase().endsWith(`-${suffix}`) || /[^aeiouy]{3}/.test(suffix))) t = t.slice(0, -5).trim();
  return t || brand;
};
/** The US name is this medicine's name plus something ("Travatan Z", "Envarsus XR"). */
export const isOtherPresentation = (name: string, usName: string, usGeneric?: string | null): boolean =>
  currentName(usName) !== currentName(name) && currentName(tidyUsName(usName, usGeneric)).startsWith(`${currentName(name)} `);

interface UsLabelRef { brand: string; raw: string; app?: string }
let bySlug = new Map<string, UsLabelRef>();
let byBrand = new Map<string, UsLabelRef>();

/** Same-product entries of the US label index (called whenever the index is loaded). */
export const setUsLabelProducts = (drugs: Record<string, { brand?: string; match?: string; app?: string; usGeneric?: string | null }>): void => {
  bySlug = new Map();
  byBrand = new Map();
  for (const [slug, e] of Object.entries(drugs || {})) {
    if (e?.match !== 'brand' || !e.brand) continue;
    const ref = { brand: tidyUsName(e.brand, e.usGeneric), raw: e.brand, ...(isApplication(e.app) ? { app: e.app.toUpperCase() } : {}) };
    bySlug.set(slug, ref);
    for (const k of [usNorm(e.brand), usNorm(ref.brand)]) if (!byBrand.has(k)) byBrand.set(k, ref);
  }
};

/** The US label of this very product. The EMA page counts only when it is the medicine's
 *  own: US cards and class lists carry the page of ANY product with the substance. */
const labelOf = (d: UsStatusInput): UsLabelRef | undefined => {
  const slug = (d.emaUrl || '').split('/EPAR/')[1]?.trim() || '';
  if (slug && currentName(slug) === currentName(d.brandName) && bySlug.has(slug)) return bySlug.get(slug);
  return byBrand.get(currentName(d.brandName));
};

export const describeUsStatus = (d: UsStatusInput, fmt: (iso: string) => string, dates: UsDateSource): UsStatus => {
  const v = d.approvalDate || '';
  const label = labelOf(d);
  const app = isApplication(d.applicationNumber) ? d.applicationNumber.toUpperCase() : label?.app;
  const approved = (iso?: string, name?: string): UsStatus | undefined => {
    const f = iso && /^\d{4}-\d{2}/.test(iso) ? fmt(iso) : '';
    return f ? { state: 'approved', text: `Approved ${f}${name ? ` as ${name}` : ''}`, date: f, app } : undefined;
  };
  // The US name, where it is another one (Forxiga → FARXIGA).
  const alias = label && ![label.brand, label.raw].some((n) => currentName(n) === currentName(d.brandName)) ? label.brand : undefined;

  const own = approved(v);
  if (own) return own;
  const m = v.match(/^Same substance in US \((.+), (\d{4}-\d{2}(?:-\d{2})?)\)$/);
  if (app) {
    const us = label?.brand || d.brandName;
    // A date belongs here only if it is this product's: the snapshots' first approval of
    // the US name, or a recent approval of this very application — a newer application
    // of an old brand (new form, new indication) is not its first approval.
    const dated = dates.first(us) || (label && dates.first(label.raw))
      || (m && usNorm(m[1]) === usNorm(us) ? m[2] : undefined)
      || dates.recent(us).find((r) => r.app?.toUpperCase() === app)?.d;
    if (alias && isOtherPresentation(d.brandName, alias)) {
      const f = dated ? fmt(dated) : '';
      return { state: 'related', text: `Related US product: ${alias} (${app}), approved${f ? ` ${f}` : ' — approval date not in app data'}`, app, note: RELATED_NOTE };
    }
    return approved(dated, alias)
      || { state: 'undated', text: `Approved${alias ? ` as ${alias}` : ''} (${app}) — approval date not in app data`, app, note: UNDATED_NOTE };
  }
  if (!label) {
    const recent = dates.recent(d.brandName).slice().sort((a, b) => a.d.localeCompare(b.d))[0];
    const hit = approved(recent?.d);
    if (hit) return { ...hit, app: recent.app };
  }
  if (m) return { state: 'substance', text: `Same substance approved in the US as ${m[1]}, ${fmt(m[2]) || m[2]}` };
  return { state: 'none', text: 'No FDA approval record in app data', note: label ? NO_APPLICATION_NOTE : US_COVERAGE_NOTE };
};
