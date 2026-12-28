/**
 * Sentence-level comparison of two label sections (EU SmPC vs US Prescribing
 * Information, or two EU labels) for the comparison panel's "highlight
 * differences" view.
 *
 * Why not a plain word diff: the SmPC and the USPI are written by different
 * authors in different regulatory styles, so a raw word diff lights up nearly
 * everything. What an assessor wants to see is the CLAIM that exists on one
 * side only (a population, a line of therapy, a contraindication, a boxed
 * warning) and the NUMBER that differs inside an otherwise matching sentence
 * (dose, age limit, threshold). So:
 *
 *   1. each section is cut into units — sentences for prose, one unit per
 *      table (labelBlocks); tables are shown, not compared, unless identical;
 *   2. units are matched across the two sides by token overlap (Dice
 *      coefficient on content words, cross-reference markers such as "( 1.1 )"
 *      or "(see section 5.1)" removed first), greedily, best pair first;
 *   3. an unmatched unit is "unique" to its side; a matched pair whose tokens
 *      differ is "changed", with the differing words marked and numbers that
 *      differ marked separately.
 *
 * Deterministic, runs in the browser on bundled text, no network. The result
 * carries the ORIGINAL text, so the rendering never shows normalised tokens.
 */

/** 'table' = shown, not compared: rows of two differently built tables do not correspond, so
 *  "0.3 mg/kg" here and "1.5 mg/kg" there would be marked as a dose difference that is none. */
export type UnitKind = 'boilerplate' | 'same' | 'unique' | 'changed' | 'heading' | 'table';
export type WordKind = 'same' | 'diff' | 'num';

export interface DiffWord { t: string; k: WordKind }
export interface DiffUnit {
  /** Original text of the sentence / table block. */
  text: string;
  k: UnitKind;
  /** Index of the source line the unit came from (prose is re-joined per line). */
  line: number;
  /** Table block — rendered as a block, never compared cell by cell. */
  table?: boolean;
  /** The table's own HTML (US labels). */
  html?: string;
  /** For 'changed' units: the text split into whitespace chunks with their mark. */
  words?: DiffWord[];
  /** Overlap with the matched unit on the other side (0–1), for 'same'/'changed'. */
  sim?: number;
  /** Index of the matched unit on the other side, for 'same'/'changed'. */
  pair?: number;
}

export interface SectionDiff {
  a: DiffUnit[];
  b: DiffUnit[];
  stats: { uniqueA: number; uniqueB: number; changed: number; tables: number; unitsA: number; unitsB: number };
}

/** Two units are the same statement when their (IDF-weighted) content-word overlap is at least this. */
export const MATCH_THRESHOLD = 0.4;
/** Sections whose pairwise comparison would exceed this many unit pairs are not diffed. */
const MAX_PAIRS = 400_000;

const STOP = new Set(['a', 'an', 'the', 'of', 'in', 'for', 'and', 'or', 'with', 'to', 'is', 'are', 'as', 'by', 'be', 'at', 'on', 'this', 'that', 'it', 'its', 'see', 'section', 'who', 'have', 'has', 'been', 'after', 'following']);

// The two labels say the same thing in two regulatory dialects. Before matching,
// multi-word phrases and British/American spellings are folded to one form —
// only for MATCHING; the rendered text is always the original.
const PHRASES: [RegExp, string][] = [
  [/\bsingle[- ]agent\b/g, 'monotherapy'],
  [/\bas monotherapy\b/g, 'monotherapy'],
  [/\bfirst[- ]line\b/g, 'firstline'], [/\bsecond[- ]line\b/g, 'secondline'], [/\bthird[- ]line\b/g, 'thirdline'],
  [/\bp(a)?ediatric patients?\b/g, 'pediatric'], [/\badolescents?\b/g, 'pediatric'], [/\bchildren\b/g, 'pediatric'],
  [/\baged (\d+) years and (older|above)\b/g, '$1 years and older'], [/\b(\d+) years of age and (older|above)\b/g, '$1 years and older'],
  [/\bin combination with\b/g, 'with'], [/\bcombined with\b/g, 'with'],
  [/\bprotein[- ]bound paclitaxel\b/g, 'nabpaclitaxel'], [/\bpaclitaxel protein[- ]bound\b/g, 'nabpaclitaxel'], [/\bnab[- ]paclitaxel\b/g, 'nabpaclitaxel'],
  [/\bplatinum[- ](containing|based) chemotherapy\b/g, 'platinum chemotherapy'],
  [/\bdisease progression\b/g, 'progression'], [/\bprogressed\b/g, 'progression'],
  [/\bprior (therapy|treatment)\b/g, 'priortherapy'], [/\bprevious (therapy|treatment)\b/g, 'priortherapy'],
  [/\bmarketing authori[sz]ation\b/g, 'approval'],
];
const SYNONYMS: Record<string, string> = {
  tumour: 'tumor', tumours: 'tumors', carcinoma: 'cancer', carcinomas: 'cancers', neoplasm: 'cancer', malignancy: 'cancer',
  oesophageal: 'esophageal', oesophagus: 'esophagus', haematological: 'hematological', haematologic: 'hematologic',
  leukaemia: 'leukemia', anaemia: 'anemia', oedema: 'edema', diarrhoea: 'diarrhea', paediatric: 'pediatric',
  authorised: 'approved', authorized: 'approved', medicinal: 'drug', product: 'drug',
  adults: 'adult', patients: 'patient', dosage: 'dose', doses: 'dose', dosing: 'dose', recommended: 'recommend',
  administered: 'administer', administration: 'administer', infusion: 'infuse', infused: 'infuse', intravenously: 'intravenous',
  indicated: 'indicate', indication: 'indicate', treatment: 'treat', treating: 'treat', therapy: 'treat',
  weeks: 'week', wk: 'week', q3w: 'every 3 week', q6w: 'every 6 week', q2w: 'every 2 week', q4w: 'every 4 week',
  minutes: 'minute', min: 'minute', hours: 'hour', hrs: 'hour', hr: 'hour', days: 'day', months: 'month', years: 'year', yrs: 'year',
  // Oncology abbreviations the US label uses where the EU spells the disease out.
  nsclc: 'non small cell lung cancer', sclc: 'small cell lung cancer', hnscc: 'head neck squamous cell cancer',
  rcc: 'renal cell cancer', ccrcc: 'clear cell renal cell cancer', hcc: 'hepatocellular cancer', mcc: 'merkel cell cancer',
  tnbc: 'triple negative breast cancer', crc: 'colorectal cancer', chl: 'classical hodgkin lymphoma',
  pmbcl: 'primary mediastinal large b cell lymphoma', cscc: 'cutaneous squamous cell cancer', mpm: 'malignant pleural mesothelioma',
  btc: 'biliary tract cancer', gej: 'gastroesophageal junction', nmibc: 'non muscle invasive bladder cancer', mibc: 'muscle invasive bladder cancer',
  dlbcl: 'diffuse large b cell lymphoma', aml: 'acute myeloid leukemia', all: 'acute lymphoblastic leukemia', cll: 'chronic lymphocytic leukemia',
  cml: 'chronic myeloid leukemia', mm: 'multiple myeloma', gist: 'gastrointestinal stromal tumor', msi: 'microsatellite instability',
  dmmr: 'mismatch repair deficient', tmb: 'tumor mutational burden', gastro: 'gastro', oesophagogastric: 'esophagogastric',
};

// Numbers and units: the two labels write the same quantity differently. Thousands
// separators ("1 000", "1,000" vs "1000"), the upper limit of normal ("1.5 x ULN",
// "1.5 × ULN", "1.5 times the upper limit of normal"), the micro sign, and the
// US-only imperial duplicate of a metric value ("68 kg (150 lb)", "104 °F") must not
// read as a different clinical threshold. A genuine unit change (mg/dL vs mmol/L)
// is still shown — it cannot be folded without a conversion the label never states.
const NUMBERS: [RegExp, string][] = [
  [/(\d)[ ,](\d{3})(?!\d)/g, '$1$2'], [/(\d)[ ,](\d{3})(?!\d)/g, '$1$2'],        // 1 000 000 → 1000000 (two passes)
  [/\b(\d+(?:[.,]\d+)?)\s*(?:x|×|times)\s*(?:the\s+)?(?:upper limit of normal|uln)\b/g, '$1 uln'],
  [/\bupper limit of (?:the )?normal\b/g, 'uln'],
  [/\(\s*\d+(?:\.\d+)?\s*(?:lb|lbs|pounds)\s*\)/g, ' '], [/\b\d+(?:\.\d+)?\s*(?:lb|lbs|pounds)\b/g, ' '],
  [/\(\s*\d+(?:\.\d+)?\s*°?\s*f\s*\)/g, ' '],
  [/[µμ]/g, 'u'], [/\bmc(g|l)\b/g, 'u$1'],                                    // µg = mcg, µL = mcL
];
const fold = (s: string): string => {
  let t = s.toLowerCase();
  for (const [re, rep] of NUMBERS) t = t.replace(re, rep);
  for (const [re, rep] of PHRASES) t = t.replace(re, rep);
  return t;
};

/** Standard EU SmPC wording of section 4.3 that the US label states differently or not at
 *  all ("Hypersensitivity to the active substance or to any of the excipients …"): shown,
 *  but never counted as a difference. */
export const BOILERPLATE = /^hypersensitivity to the active substances?(?: \([^)]*\))? or to any of the excipients\b/i;

/** openFDA runs the US Highlights line and the full section together, so a label without
 *  contraindications reads "4 CONTRAINDICATIONS None. None. ( 4 )" (a quarter of the US
 *  labels). Shown once — and only when the section consists of nothing else. */
export const singleNone = (text: string): string => {
  const m = /^\s*((?:\d+\.?\s+)?CONTRAINDICATIONS)\s+None\s*\.?\s+(?:•\s*)?None\s*\.?\s*(?:\(\s*[\d.]+\s*\)\s*\.?)?\s*$/.exec(text);
  return m ? `${m[1]} None.` : text;
};

// A line with ≥2 runs of multiple spaces is an aligned table row (pdftotext, EU side).
const isTabularLine = (l: string): boolean => (l.match(/ {2,}/g) || []).length >= 2;

/** Cross-reference markers carry no clinical content and differ by convention per jurisdiction. */
const stripRefs = (s: string): string =>
  s
    .replace(/\(\s*\d+(?:\.\d+)*(?:\s*,\s*\d+(?:\.\d+)*)*\s*\)/g, ' ')   // US "( 1.1 )", "(2.3)", "( 1.18 , 2.1 )"
    .replace(/\(\s*see\s+sections?[^)]*\)/gi, ' ')            // EU "(see section 5.1)"
    .replace(/\bsections?\s+\d+(?:\.\d+)*(?:(?:\s*,\s*|\s+and\s+)\d+(?:\.\d+)*)*/gi, ' ')   // "…criteria, see section 5.1)", "sections 4.4 and 5.1"
    .replace(/\[see[^\]]*\]/gi, ' ');                          // US "[see Warnings and Precautions (5.2)]"

const isNumeric = (t: string): boolean => /^\d/.test(t);

/** Content tokens of a text: lower-case, accents removed, numbers kept with their decimals ("2.5", "12"). */
export const tokens = (s: string): string[] => {
  const norm = fold(stripRefs(s)).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const out: string[] = [];
  for (const m of norm.matchAll(/[a-z0-9]+(?:[.,][0-9]+)?/g)) {
    const t = m[0].replace(',', '.');
    if (STOP.has(t) || (t.length <= 1 && !isNumeric(t))) continue;
    const syn = SYNONYMS[t];
    if (syn && syn.includes(' ')) out.push(...syn.split(' ')); else out.push(syn || t);
  }
  return out;
};

/** A heading / product-presentation line, not a claim: short, no sentence punctuation, no number; or a "▸ BRAND 25 mg/mL …" line. */
export const isHeading = (text: string): boolean => {
  const t = text.trim();
  if (/^[▸•]/.test(t) && /\b(mg|ml|mg\/ml|tablets?|capsules?|solution|concentrate|injection|powder|suspension)\b/i.test(t)) return true;
  if (/^\d+(\.\d+)*\s+[A-Z][A-Z\s&/,-]{3,}$/.test(t)) return true;                       // "4 CONTRAINDICATIONS"
  return !/[.;:]\s*$/.test(t) && t.split(/\s+/).length <= 8 && !/\d/.test(t);
};

/** US subsection titles run into their first sentence: "1.5 Classical Hodgkin Lymphoma KEYTRUDA is indicated…". */
const stripSubsectionTitle = (t: string): string => t.replace(/^\d+\.\d+\s+(?:[A-Z][A-Za-z-]*\s+){1,7}(?=[A-Z]{3,}\b)/, '');

/** US sections open with their number + capitalised title on the same line as the text: "1 INDICATIONS AND USAGE X is…". */
const stripSectionTitle = (text: string): string =>
  text.replace(/^\s*\d+(?:\.\d+)*\s+(?:[A-Z][A-Z&/,()-]*\s+)+?(?=[A-Z][a-z]|[A-Z0-9][A-Za-z0-9-]*\s+[a-z])/, '');

const counts = (ts: string[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const t of ts) m.set(t, (m.get(t) || 0) + 1);
  return m;
};

/** Similarity of two token multisets (0 = nothing shared, 1 = identical): the Dice
 *  coefficient, or — when one side is much longer (the EU sentence carries the
 *  qualifiers, the US Highlights line just the claim) — the overlap coefficient
 *  (shared / smaller side) slightly discounted, so containment counts as a match.
 *  With `weight`, each token counts by its weight (IDF: a word in every sentence of
 *  the section — the brand name, "indicated", "patients" — says nothing about which
 *  sentence this is). */
export const similarity = (a: string[], b: string[], weight?: (t: string) => number): number => {
  if (!a.length || !b.length) return 0;
  const w = weight || (() => 1);
  const ca = counts(a), cb = counts(b);
  let shared = 0, wa = 0, wb = 0;
  for (const [t, n] of ca) { shared += Math.min(n, cb.get(t) || 0) * w(t); wa += n * w(t); }
  for (const [t, n] of cb) wb += n * w(t);
  if (!wa || !wb) return 0;
  const dice = (2 * shared) / (wa + wb);
  const overlap = shared / Math.min(wa, wb);
  return Math.max(dice, 0.85 * overlap);
};

/** log-scaled inverse document frequency over the units of both sides. */
const idf = (sides: string[][][]): ((t: string) => number) => {
  const df = new Map<string, number>();
  let n = 0;
  for (const side of sides) for (const ts of side) { n++; for (const t of new Set(ts)) df.set(t, (df.get(t) || 0) + 1); }
  return (t) => Math.log(1 + n / (df.get(t) || 1));
};

/** Cut one prose line into sentences. No lookbehind (older WebKit), so the cut is done by scanning. */
const splitSentences = (line: string): string[] => {
  const out: string[] = [];
  let start = 0;
  // Sentence ends: ". " / "; " followed by a capital, digit, bullet or bracket;
  // and the start of a US sub-indication "( 1.2 )" marker's following clause.
  const re = /[.;]\s+(?=[A-Z0-9(•▸\-–])|\(\s*\d[\d., ]*\)\s+(?=[A-Za-z(•▸\-–])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    const cut = m[0].startsWith('(') ? m.index + m[0].trimEnd().length : m.index + 1;
    const piece = line.slice(start, cut).trim();
    // Keep abbreviations / decimals ("e.g.", "i.e.", "vs.", "approx.", "mg/kg.") together.
    if (/\b(e\.g|i\.e|vs|approx|etc|no|Fig|Tab|incl|resp)\.$/i.test(piece) || /\d\.$/.test(piece)) continue;
    // A bare cross-reference marker "( 1.2 )" belongs to the claim before it.
    if (piece && /^\(\s*\d[\d., ]*\)$/.test(piece) && out.length) out[out.length - 1] += ' ' + piece;
    else if (piece) out.push(piece);
    start = cut;
  }
  const rest = line.slice(start).trim();
  if (rest && /^\(\s*\d[\d., ]*\)$/.test(rest) && out.length) out[out.length - 1] += ' ' + rest;
  else if (rest) out.push(rest);
  return out;
};

export interface LabelBlock { text: string; table?: boolean; html?: string }

const TAGS = /<\/?(?:table|thead|tbody|tfoot|tr|th|td|caption)\b[^>]*>/gi;
const CAPTION = /^\s*Table\s+\d+[a-z]?\s*(?:[:.]|\s{2,})/i;
/** What a table torn by the PDF text extraction leaves between its aligned rows: cell
 *  remnants ("3 mg/kg", "• Oxygen requirement …"), wrapped cells and footnotes ("a Dose is …")
 *  — never a full paragraph, which starts with a capital and runs on. */
const isFragment = (l: string): boolean => /^\s*[a-z•*†‡§]/.test(l) || /\S {4,}\S/.test(l) || l.trim().length <= 60;
const MAX_GAP = 8;
const VERB = /\b(?:is|are|was|were|should|must|may|can|has|have|had|will|be|been|do|does|did|recommended|occurred|requires?|receive[sd]?|include[sd]?)\b/;
/** A full sentence: capital, five words or more, a verb, closing "." or ":". */
const isSentence = (l: string): boolean => {
  const t = l.trim();
  return !/\S {3,}\S/.test(t) && /^[A-Z]/.test(t) && /[.:]$/.test(t) && t.split(/\s+/).length >= 5 && VERB.test(t);
};
/** Sentences that stayed inside a table block (cell text, footnotes, or prose the extraction
 *  glued to it) — shown even where the table itself is not, so that no dose statement is
 *  hidden by "not compared". */
export const tableSentences = (text: string): string[] =>
  text.split('\n').slice(1).filter((l) => !isTabularLine(l.trim()) || l.length > 150).map((l) => l.trim().replace(/ {2,}/g, ' '))
    .filter((t) => t.split(' ').length >= 5 && VERB.test(t));

/** Prose lines and whole tables of an EU section (pdftotext layout, one block per table). */
const lineBlocks = (lines: string[]): LabelBlock[] => {
  const out: LabelBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const caption = CAPTION.test(lines[i]);
    let end = -1, rows = 0; // end = last line of the table starting here
    if (caption || isTabularLine(lines[i])) {
      let gap = 0;
      for (let j = i; j < lines.length; j++) {
        // A sentence standing alone after a blank line is the text after the table (Kigabeq 4.2:
        // "The recommended starting dose is 40 mg/kg/day."), however short.
        if (j > i && (CAPTION.test(lines[j]) || (!lines[j - 1].trim() && isSentence(lines[j])))) break;
        if (isTabularLine(lines[j])) { rows++; end = j; gap = 0; continue; }
        if (!lines[j].trim() || (j === i && caption)) continue;
        if (!isFragment(lines[j]) || ++gap > MAX_GAP) break;
      }
    }
    if (rows >= 2 || (caption && rows >= 1)) {
      while (end + 1 < lines.length && lines[end + 1].trim() && isFragment(lines[end + 1]) && !CAPTION.test(lines[end + 1])) end++;
      out.push({ text: lines.slice(i, end + 1).filter((l) => l.trim()).join('\n'), table: true });
      i = end + 1;
    } else out.push({ text: lines[i++] });
  }
  return out;
};

/**
 * A section as prose lines and whole tables. US sections carry every table twice: as
 * HTML (`tables`) and run together inside the text ("Day 1 Step-up dose 1 (0.06 mg/kg)
 * Day 3 …"). The run-together copy is found by its characters and replaced by the table
 * itself. `rest` = tables whose copy is not in the text (cut off by the length limit).
 */
export const labelBlocks = (text: string, tables: string[] = []): { blocks: LabelBlock[]; rest: string[] } => {
  if (!tables.length) return { blocks: lineBlocks(text.split('\n')), rest: [] };
  const at: number[] = [];
  let dense = '';
  for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) { dense += text[i]; at.push(i); }
  const found: { from: number; to: number; html: string }[] = [];
  const rest: string[] = [];
  let pos = 0;
  for (const html of tables) {
    const flat = html.replace(TAGS, '').replace(/\s+/g, '');
    const k = flat.length >= 12 ? dense.indexOf(flat, pos) : -1;
    if (k < 0) { rest.push(html); continue; }
    pos = k + flat.length;
    found.push({ from: at[k], to: at[pos - 1] + 1, html });
  }
  const blocks: LabelBlock[] = [];
  let from = 0;
  const prose = (t: string) => { if (t.trim()) blocks.push(...lineBlocks(t.split('\n'))); };
  for (const f of found) {
    prose(text.slice(from, f.from));
    blocks.push({ text: text.slice(f.from, f.to), table: true, html: f.html });
    from = f.to;
  }
  prose(text.slice(from));
  return { blocks, rest };
};

/** Name of a table block for a one-line mention: its caption, else "Table". */
export const tableName = (b: { text: string; html?: string }): string => {
  const c = b.html ? /<caption>([\s\S]*?)<\/caption>/i.exec(b.html)?.[1] : CAPTION.test(b.text) ? b.text.split('\n')[0] : '';
  return (c || '').replace(/\s+/g, ' ').trim() || 'Table';
};

// Navigational markers of the US Highlights ("… melanoma. ( 1.1 )"): links to the label's
// own subsections. Marked with an invisible character that counts as white space, so the
// comparison (which cuts sentences at these markers) reads them as before; hideNavRefs()
// drops them from what is shown.
const NAV = '\uFEFF';
const NAV_MARKED = /\s?\(\uFEFF[^()]*\)/g;
export const hideNavRefs = (text: string): string => text.replace(NAV_MARKED, '');

/** Subsection numbers ("5.1") that head a subsection somewhere in this label. */
export const subsectionNumbers = (texts: string[]): Set<string> => {
  const out = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/(?:^|\s)(\d{1,2}\.\d{1,2}) (?=[A-Z])/g)) out.add(m[1]);
  return out;
};

/**
 * Mark the navigational markers of a US section. Deliberately narrow — a number in
 * brackets can be a clinical value: only openFDA's spaced form "( 1.1 , 2.3 )", only in
 * the Highlights part (before the first "1.1 Title" of the section), only numbers that
 * are subsections of this very label (or the section itself), never inside "[see …]"
 * and never straight after a number or a unit.
 */
export const markNavRefs = (text: string, subsections: Set<string>): string => {
  const own = /^\s*(\d{1,2}) [A-Z]{2}/.exec(text)?.[1];
  if (!own) return text;
  const body = text.search(new RegExp(`\\s${own}\\.1 [A-Z]`));
  const end = body >= 0 ? body : own === '1' || own === '4' ? text.length : 0;
  return text.replace(/\( (\d{1,2}(?:\.\d{1,2})?(?: ?, ?\d{1,2}(?:\.\d{1,2})?)*) \)/g, (all, refs: string, i: number) => {
    const before = text.slice(Math.max(0, i - 400), i);
    const nav = i < end
      && refs.split(',').every((r) => (r.includes('.') ? subsections.has(r.trim()) : r.trim() === own))
      && before.lastIndexOf('[') <= before.lastIndexOf(']')
      && !/(?:[\d%=<>≥≤±]|\b(?:mg|mcg|g|kg|mL|L|n|N|HR|days?|weeks?|months?|years?|median|mean|ratio|score))\s*$/.test(before);
    return nav ? `(${NAV} ${refs} )` : all;
  });
};

/** Units of a section: sentences per prose line, one unit per table. */
export const splitUnits = (text: string, tables?: string[]): { text: string; line: number; table?: boolean; html?: string }[] => {
  const units: { text: string; line: number; table?: boolean; html?: string }[] = [];
  let lineNo = 0;
  for (const b of labelBlocks(stripSectionTitle(text.replace(/\uF0B7/g, '•')), tables).blocks) {
    if (b.table) units.push({ ...b, line: lineNo });
    else {
      const line = b.text.replace(/ {2,}/g, ' ').trim();
      if (line) for (const s of splitSentences(line)) units.push({ text: stripSubsectionTitle(s), line: lineNo });
    }
    lineNo++;
  }
  return units;
};

/** Inside a matched pair only NUMBERS and clinically decisive words are marked. Painting
 *  every token one side lacks ("patients", "undergone", "indicated") marks style, not
 *  substance — the pair's amber background already says the wording differs. Tokens are
 *  compared after folding (SYNONYMS), so the list is in folded form. */
export const DECISIVE = new Set([
  // negation / limits (quantities themselves are numbers and always marked)
  'not', 'no', 'none', 'never', 'only', 'except', 'unless', 'without', 'contraindicated', 'limitation', 'limitations', 'maximum', 'minimum', 'exceed',
  // treatment setting / line
  'adjuvant', 'neoadjuvant', 'perioperative', 'maintenance', 'firstline', 'secondline', 'thirdline', 'priortherapy', 'progression',
  'metastatic', 'resectable', 'unresectable', 'locally', 'advanced', 'recurrent', 'refractory', 'relapsed', 'residual',
  'monotherapy', 'alone', 'chemotherapy', 'radiotherapy', 'chemoradiotherapy',
  // population (see POPULATION: painted only against a stated population on the other side)
  'adult', 'pediatric', 'infant', 'neonate', 'elderly', 'pregnancy', 'pregnant', 'lactation', 'breastfeeding', 'hepatic', 'renal', 'impairment',
  'male', 'female', 'women', 'men',
  // route / form (frequency words carry their number, which is marked anyway)
  'oral', 'intravenous', 'subcutaneous', 'intramuscular', 'intrathecal', 'topical', 'inhaled', 'once', 'twice', 'daily', 'weekly', 'monthly',
  // biomarker / status words
  'positive', 'negative', 'expressing', 'mutation', 'mutations', 'wild', 'deficient', 'proficient',
  // severity / action
  'severe', 'fatal', 'boxed', 'discontinue', 'withhold', 'interrupt',
]);
/** "in adults" on one side and no age on the other is a style difference; "adults" vs
 *  "pediatric (12 years and older)" is a population difference. */
const POPULATION = new Set(['adult', 'pediatric', 'infant', 'neonate', 'elderly', 'year', 'month', 'kg']);

/** Whitespace chunks of a sentence marked by whether their tokens are among the side's unshared tokens. */
const markWords = (text: string, unshared: Map<string, number>, theirs: string[]): DiffWord[] => {
  const left = new Map(unshared);
  const theirPopulation = theirs.some((t) => POPULATION.has(t));
  return text.split(/(\s+)/).map((chunk) => {
    if (!chunk.trim()) return { t: chunk, k: 'same' as WordKind };
    let k: WordKind = 'same';
    for (const t of tokens(chunk)) {
      const n = left.get(t) || 0;
      if (n <= 0) continue;
      left.set(t, n - 1);
      if (isNumeric(t)) k = 'num';
      else if (k !== 'num' && DECISIVE.has(t) && (!POPULATION.has(t) || theirPopulation)) k = 'diff';
    }
    return { t: chunk, k };
  });
};

const unsharedTokens = (mine: string[], theirs: string[]): Map<string, number> => {
  const ct = counts(theirs), out = new Map<string, number>();
  for (const [t, n] of counts(mine)) if (n > (ct.get(t) || 0)) out.set(t, n - (ct.get(t) || 0));
  return out;
};

/**
 * Compare two section texts. Returns null when either side is empty or the
 * sections are too large to compare in the browser (the panel then shows the
 * plain text, as before).
 */
export const diffSections = (textA: string, textB: string, threshold = MATCH_THRESHOLD, tablesA?: string[], tablesB?: string[]): SectionDiff | null => {
  if (!textA?.trim() || !textB?.trim()) return null;
  const ua = splitUnits(textA, tablesA), ub = splitUnits(textB, tablesB);
  if (!ua.length || !ub.length || ua.length * ub.length > MAX_PAIRS) return null;
  const ta = ua.map((u) => tokens(u.text)), tb = ub.map((u) => tokens(u.text));
  const ha = ua.map((u) => !u.table && isHeading(u.text)), hb = ub.map((u) => !u.table && isHeading(u.text));
  const w = idf([ta, tb]);

  // Every candidate pair above the threshold, best first; greedy one-to-one assignment.
  const pairs: { i: number; j: number; s: number }[] = [];
  for (let i = 0; i < ua.length; i++) {
    if (!ta[i].length || ha[i]) continue;
    for (let j = 0; j < ub.length; j++) {
      if (!tb[j].length || hb[j] || !!ua[i].table !== !!ub[j].table) continue;
      const s = similarity(ta[i], tb[j], w);
      if (s >= threshold) pairs.push({ i, j, s });
    }
  }
  pairs.sort((x, y) => y.s - x.s);
  const matchA = new Map<number, { j: number; s: number }>(), matchB = new Map<number, { i: number; s: number }>();
  for (const p of pairs) {
    if (matchA.has(p.i) || matchB.has(p.j)) continue;
    matchA.set(p.i, { j: p.j, s: p.s });
    matchB.set(p.j, { i: p.i, s: p.s });
  }
  // A label can state one claim twice (the EU SmPC repeats 4.1 per presentation;
  // the US PI has Highlights and the full section). A unit still unmatched may
  // pair with a counterpart that already has a partner — a repeat is not a difference.
  for (const p of pairs) {
    if (!matchA.has(p.i)) matchA.set(p.i, { j: p.j, s: p.s });
    if (!matchB.has(p.j)) matchB.set(p.j, { i: p.i, s: p.s });
  }

  const build = (units: typeof ua, mine: string[][], theirs: string[][], heads: boolean[], match: Map<number, { j: number; s: number }>): DiffUnit[] =>
    units.map((unit, i) => {
      const u = { ...unit, text: hideNavRefs(unit.text) };
      if (heads[i]) return { ...u, k: 'heading' };
      const m = match.get(i);
      if (u.table) {
        const identical = !!m && !unsharedTokens(mine[i], theirs[m.j]).size && !unsharedTokens(theirs[m.j], mine[i]).size;
        return identical ? { ...u, k: 'same', sim: m!.s, pair: m!.j } : { ...u, k: 'table' };
      }
      if (!m) return { ...u, k: BOILERPLATE.test(u.text) ? 'boilerplate' : mine[i].some((t) => !isNumeric(t)) ? 'unique' : 'same' };
      const unshared = unsharedTokens(mine[i], theirs[m.j]);
      // A number the counterpart states in its neighbouring sentence is not a
      // difference: the US Highlights split one EU sentence into two lines
      // ("…melanoma. ( 1.1 ) for the adjuvant treatment of adult and pediatric (12 years and older)…").
      for (const t of [...unshared.keys()]) {
        if (isNumeric(t) && [theirs[m.j - 1], theirs[m.j + 1]].some((n) => n && n.includes(t))) unshared.delete(t);
      }
      if (!unshared.size) return { ...u, k: 'same', sim: m.s, pair: m.j };
      return { ...u, k: 'changed', sim: m.s, pair: m.j, words: markWords(u.text, unshared, theirs[m.j]) };
    });

  const a = build(ua, ta, tb, ha, matchA);
  const b = build(ub, tb, ta, hb, new Map([...matchB].map(([j, v]) => [j, { j: v.i, s: v.s }])));
  return {
    a,
    b,
    stats: {
      uniqueA: a.filter((u) => u.k === 'unique').length,
      uniqueB: b.filter((u) => u.k === 'unique').length,
      changed: a.filter((u) => u.k === 'changed').length,
      tables: [...a, ...b].filter((u) => u.k === 'table').length,
      unitsA: a.length,
      unitsB: b.length,
    },
  };
};
