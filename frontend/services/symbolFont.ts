/**
 * Signs lost in the text extraction of EMA PDFs.
 *
 * Many SmPCs set ≥ ≤ ± × µ and Greek letters in the fonts "Symbol" / "Wingdings". The
 * extracted text then holds private-use codes (U+F0xx), which no normal font can show:
 * "1.0 × 10⁹/L" read as "1.0109/L". readableSymbols() puts the printed sign back when a
 * stored text is loaded (labelFiles.ts, liveData.ts) — AFTER its hash check, so the
 * stored files and their hashes stay as they are.
 *
 * Every code below occurs in the stored labels (28.12.2026: 2,966 places) and was read in
 * its contexts; "PDF" = compared with the printed page of the official document. A code
 * with two meanings (Symbol vs. Wingdings) is decided by its neighbours. Everything else
 * becomes the visible mark "[?]" — never a guess, never silently nothing.
 */
export const UNREADABLE = '[?]';

const SIGNS: Record<string, string> = {
  // Comparison signs and operators (Adobe Symbol encoding)
  '\uF0B3': '≥',  // PDF Januvia
  '\uF0A3': '≤',  // PDF Kadcyla
  '\uF03C': '<',  // PDF Kadcyla
  '\uF03E': '>',  // PDF Kadcyla
  '\uF0B1': '±',
  '\uF0B4': '×',  // PDF Kadcyla
  '\uF0B8': '÷',
  '\uF0BB': '≈',
  '\uF07E': '~',
  '\uF03D': '=',
  '\uF0D6': '√',
  '\uF0A5': '∞',
  '\uF0D7': '·',
  '\uF096': '•',  // PDF Conbriza "ng•h/ml"
  // Prints as a dash in ranges ("Grade 3–4", PDF Columvi), as minus and as list dash
  '\uF02D': '-',
  // Greek
  '\uF061': 'α',  // PDF Fabrazyme
  '\uF062': 'β',
  '\uF067': 'γ',  // PDF Januvia "PPARγ"
  '\uF064': 'δ',
  '\uF065': 'ε',
  '\uF06B': 'κ',
  '\uF06D': 'µ',  // PDF Kadcyla
  '\uF074': 'τ',
  '\uF066': 'φ',  // PDF Enbrel (footnote mark)
  '\uF044': 'Δ',
  // Punctuation, marks
  '\uF020': ' ',
  '\uF028': '(',  // PDF Kadcyla
  '\uF03B': ';',
  '\uF05B': '[',
  '\uF05D': ']',
  '\uF0B0': '°',
  '\uF02A': '∗',
  '\uF0DE': '∗',  // PDF Cinryze "500 Units(*)" — not the ⇒ of the Symbol table
  '\uF0D4': '™',  // PDF Conbriza
  '\uF6DA': '®',
  '\uF6DB': '™',
  '\uF0AE': '→',
  // Wingdings
  '\uF0B7': '•',
  '\uF09F': '•',
  '\uF0A7': '▪',
  '\uF0E0': '→',  // PDF Lyumjev
  '\uF09E': '→',  // PDF Fiasp
  '\uF0A8': '□',  // PDF Zometa (chart legend)
  // Pieces of tall brackets around a formula, and the line of a chart legend
  '\uF8EE': '⎡', '\uF8EF': '⎢', '\uF8F0': '⎣', '\uF8F9': '⎤', '\uF8FA': '⎥', '\uF8FB': '⎦',
  '\uF8E7': '—',  // PDF Opdivo
};

/** Codes with more than one meaning: replaced only where the neighbours leave no doubt. */
const IN_CONTEXT: Array<[RegExp, string]> = [
  // × between a number and "10" (a power of ten) or "ULN" — PDF Tecvayli, Akeega
  [/(?<=\d\s*)\uF0CD(?=\s*(?:10|(?:the\s+)?ULN))/g, '×'],
  // % after a number; the footnote mark ‖ elsewhere in the sitagliptin labels — PDF Januvia
  [/(?<=\d ?)\uF025/g, '%'],
  [/(?<=(?:daily\)?|therapy)\s*)\uF025|\uF025(?=\s*HbA)/g, '‖'],
  // Chain type "IgG1λ"; ● in the line of a chart legend — PDF Opdivo
  [/(?<=IgG\d ?)\uF06C/g, 'λ'],
  [/(?<=[-—\uF8E7]\s?)\uF06C|\uF06C(?=\s?[-—\uF8E7])/g, '●'],
  // Other markers of chart legends — PDF Opdivo, Skyrizi
  [/(?<=[-—\uF8E7]\s?)\uF0A6|\uF0A6(?=\s?[-—\uF8E7])/g, '○'],
  [/(?<=[-—\uF8E7]\s?)\uF072|\uF072(?=\s?[-—\uF8E7])/g, '△'],
  [/(?<=[-—\uF8E7]\s?)\uF0DA|\uF0DA(?=\s?[-—\uF8E7])/g, '∗'],
  [/\uF0A1(?=\uF0A1*○)|(?<=○\uF0A1*)\uF0A1/g, '○'],
  // Prime of a chemical name: "5′-oxo"
  [/(?<=\d)\uF0A2(?=-)/g, '′'],
  // "1.20 m2" — a lone Symbol digit is otherwise a page number caught in the text (Azomyr)
  [/(?<=\d m)\uF032/g, '²'],
];

const LOST = /[\uE000-\uF8FF\uFFFD\u0000-\u0008\u000B\u000E-\u001F]/;
const LOST_ALL = new RegExp(LOST.source, 'g');
// The raised exponent is lost in every label: "1.0 x 109/L" (EU) and "1.0 x 10 9 /L" (US) are
// printed "1.0 x 10⁹/L". It is put back only after a multiplication sign and where the next
// words leave no other reading: "per volume", or a count of cells, vector genomes or viruses
// ("3 × 106 CD34+ cells/kg" is 3 million, not 318).
const TIMES = String.raw`(\d\)?\s?[×x]\s?10) ?`;
const VOLUME = String.raw`\/\s?(?:(?:[µμ]?[lL]|m[lL]|mcL)a?|microliter|kg|mm ?3|mm³)\b|per L\b|[µμ]L\b`;
const COUNTED = String.raw`(?:total |viable |purified |anti-)*(?:CD ?\d|CAR\b|T cells?\b|cells?\b|TNC\b|vg\b|gc\b|vp\b|vector genomes?\b|genome copies\b|viral particles\b|copies\/|PFU\b|plaque-forming|Inf\.U|IU\b|doses?\b|lymphocytes|platelets|neutrophils|microspheres)`;
const POWERS: RegExp[] = [
  new RegExp(`${TIMES}(1[0-5]|[3-9])(?=\\s?(?:${VOLUME}))`, 'g'),
  new RegExp(`${TIMES}(1[0-5]|[3-9])(?=\\s?\\]?\\s?(?:${COUNTED}))`, 'g'),
  /(\d\.\d+\s?×\s?10)(1[1-5])(?![\d.,])/g,   // "5.5 × 1014": table of total vector genomes, Zolgensma
];
// "0.4 × 106 to 1 × 10⁶ cells": the first number of a range or list, once the last is known
const POWER_IN_RANGE = new RegExp(`${TIMES}(1[0-5]|[3-9])(?=\\s?(?:,|,? ?(?:and|or|to)\\b|[-–])\\s?[\\d.]+\\s?[×x]\\s?10[⁰¹²³⁴⁵⁶⁷⁸⁹])`, 'g');
const RAISED = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const raise = (_: string, times: string, n: string) => times + [...n].map((d) => RAISED[Number(d)]).join('');

/** The text as printed in the official document, as far as the lost signs can be known. */
export const readableSymbols = (text: string): string => {
  let t = text;
  if (LOST.test(t)) {
    for (const [re, sign] of IN_CONTEXT) t = t.replace(re, sign);
    t = t.replace(LOST_ALL, (c) => SIGNS[c] ?? UNREADABLE);
  }
  for (const re of POWERS) t = t.replace(re, raise);
  return t.replace(POWER_IN_RANGE, raise).replace(POWER_IN_RANGE, raise);
};

/** readableSymbols() for every text of a loaded JSON document (changed in place). */
export const restoreSymbols = <T>(value: T): T => {
  if (typeof value === 'string') return readableSymbols(value) as T;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    for (const k of Object.keys(o)) o[k] = restoreSymbols(o[k]);
  }
  return value;
};
