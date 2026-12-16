/**
 * New or changed uses of authorised EU medicines that the label does not carry
 * yet: positive CHMP opinions on an extension of indication, and applications
 * for one that the company withdrew. From EMA's post-authorisation list, EMA's
 * page of each procedure and the Commission's Union Register
 * (scripts/build-eu-extensions.py). Starts empty; services/liveData.ts loads it.
 */

/** '' unchanged · 'n' new words (EMA: bold) · 'o' removed words (EMA: struck through) */
export type Mark = '' | 'n' | 'o';
export type Paragraph = Array<[Mark, string]>;
export type ExtensionState = 'pending' | 'unknown' | 'decided' | 'done' | 'withdrawn';

export interface EuExtension {
  key: string;
  num: string;
  slug: string;
  name: string;
  kind: 'opinion' | 'withdrawn';
  date: string;               // opinion / withdrawal, YYYY-MM-DD
  url: string;
  proc: string | null;
  change: string | null;      // "new indication", "extension to an existing indication", …
  text: Paragraph[] | null;   // null = wording not read yet
  decided: string | null;     // Commission decision, matched by procedure number
  state: ExtensionState;
}

let bySlug = new Map<string, EuExtension[]>();
let listDate: string | null = null;

export const __setEuExtensions = (d: { generated?: string; items?: EuExtension[] }): void => {
  const next = new Map<string, EuExtension[]>();
  for (const it of d.items || []) {
    // "done": the SmPC in the app is at least as new as the decision — nothing to announce.
    if (!it.slug || it.state === 'done') continue;
    next.set(it.slug, [...(next.get(it.slug) || []), it]);
  }
  bySlug = next;
  listDate = d.generated || null;
};

export const extensionListDate = (): string | null => listDate;

/** Extensions of the medicine behind an EMA page address, newest first. */
export const extensionsFor = (emaUrl?: string): EuExtension[] => {
  const slug = (emaUrl || '').split('/EPAR/')[1]?.trim().replace(/-previously-.*$/, '');
  return slug ? bySlug.get(slug) || [] : [];
};

/** Opinion + 67 days: the legal period, the same estimate as for new medicines. */
export const estimatedDecision = (opinion: string): string =>
  new Date(Date.parse(opinion) + 67 * 864e5).toISOString().slice(0, 10);

const fmt = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

const what = (e: EuExtension): string =>
  !e.change ? 'New or changed use' : /^new\b/i.test(e.change) ? 'New use' : 'Change of use';

/** Heading and explanation — the same words on screen and in the PDF. */
export const describeExtension = (e: EuExtension, today = new Date().toISOString().slice(0, 10)): { title: string; note: string } => {
  switch (e.state) {
    case 'decided':
      return {
        title: `${what(e)} — decided by the European Commission on ${fmt(e.decided || e.date)}`,
        note: `Follows the positive CHMP opinion of ${fmt(e.date)}. The label wording in the app may not include it yet.`,
      };
    case 'withdrawn':
      return {
        title: `Application for a change of use withdrawn on ${fmt(e.date)}`,
        note: 'The company withdrew its application. The authorised use stays as it is.',
      };
    case 'pending': {
      const due = estimatedDecision(e.date);
      return {
        title: `${what(e)} recommended — EU decision pending`,
        note: `Positive CHMP opinion of ${fmt(e.date)}. Not approved yet: ${due >= today
          ? `the European Commission usually decides within 67 days (by about ${fmt(due)}).`
          : `a decision was expected by about ${fmt(due)}, but none is in the Commission's register.`}`,
      };
    }
    default:
      return {
        title: `${what(e)} recommended — EU decision not confirmed`,
        note: `Positive CHMP opinion of ${fmt(e.date)}. The Commission has since taken a decision on this medicine, but DrugRadar cannot yet tell whether it covers this use — check the EMA page.`,
      };
  }
};

export const hasMarks = (text: Paragraph[]): boolean => text.some((p) => p.some(([m]) => m));

const LONG = 600;
/** Long wordings repeat every existing use: the paragraphs EMA changed, and whether more was left out. */
export const changedParagraphs = (text: Paragraph[]): { shown: Paragraph[]; more: boolean } => {
  const len = text.reduce((n, p) => n + p.reduce((k, [, w]) => k + w.length, 0), 0);
  if (len <= LONG || !hasMarks(text)) return { shown: text, more: false };
  const shown = text.filter((p) => p.some(([m]) => m));
  return { shown, more: shown.length < text.length };
};

/** Plain text with the marks spelled out, for the PDF and for sharing. */
export const spelledOut = (p: Paragraph): string =>
  p.map(([m, w]) => {
    if (!m) return w;
    const t = w.trim();
    return `${/^\s/.test(w) ? ' ' : ''}[${m === 'n' ? 'new' : 'removed'}: ${t}]${/\s$/.test(w) ? ' ' : ''}`;
  }).join('');
