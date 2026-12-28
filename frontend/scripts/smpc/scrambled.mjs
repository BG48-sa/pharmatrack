// Scrambled passages in text taken from a PDF. Some fonts carry no Unicode map:
// pdftotext then returns raw glyph numbers, every character 29 places too low
// ("9HU\FRPPRQ" for "Very common", U+0003 for a space). Found on 28.12.2026 in
// Mozobil (4.2 dosing) and Duloxetine Zentiva, nowhere else in 2,850 labels.
// Such a passage is never decoded: a guess has no place in a dosing text. The
// section is withheld. Mirrored in scrambled.py (shared cases: scrambled-cases.json).
//
// Signs of such a passage, in one section:
//   1. a word only readable shifted by 29 that is common or occurs in the same label;
//   2. a control character inside a token that reads shifted as "mg", "kg", "of" …;
//   3. control characters side by side, next to a digit, or alone where a digit
//      would stand: a figure may be lost ("\x14\x13" is "10");
//   4. the glyph numbers of ≤ and ≥ (0x94, 0x95) before a figure within a line.
// In a label with such a section every other section with a control character counts
// too. Anything else is a stray character, e.g. a Windows-1252 apostrophe:
// cleanText() repairs it, nothing is withheld for it.
const CP1252 = Object.fromEntries([...'€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ'].map((c, i) => [String.fromCharCode(0x80 + i), c]).filter(([k, c]) => k !== c));
const U = '\\x00-\\x08\\x0b\\x0e-\\x1f\\x7f\\x81\\x8d\\x8f\\x90\\x9d';     // control characters without a cp1252 meaning
const L = '\\x00-\\x02\\x04-\\x08\\x0e-\\x1f\\x7f\\x81\\x8d\\x8f\\x90\\x9d'; // of these, not a mere (shifted) space or line break
const ANY = /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/;
const LOST = [new RegExp(`[${U}][${L}]|[${L}][${U}]`), new RegExp(`\\d[.,]?[${L}]|[${L}][.,]?\\d`),
  /(?:^|[ \t\n(<>≤≥=~])[\x13-\x1c](?:[ \t\n).,%]|$)/, /[^ \t\n\r] *[\x94\x95] ?\d/];
const TOKEN = new RegExp(`[^ \\t\\n\\r\\f\\xa0]*[${U}][^ \\t\\n\\r\\f\\xa0]*`, 'g');
const SHORT = new Set('mg kg of to or in by the and for with not per day dose was were are from than'.split(' '));
const COMMON = new Set('common uncommon patients treatment clinical adverse reactions weight adults elderly daily years'.split(' '));
export const WITHHELD = 'unreadable in the official PDF (font without character map)';

const raw = (s) => (typeof s === 'string' ? s : s && !s.missing ? [s.text || '', ...(s.tables || [])].join('\n') : '').replace(/<\/?[a-z][^>]*>/gi, ' ');
const up29 = (w) => [...w].map((c) => String.fromCharCode(c.charCodeAt(0) + 29)).join('');

/** Names of the sections that hold a scrambled passage. */
export function scrambledSections(sections) {
  const all = Object.entries(sections || {}).map(([k, s]) => [k, raw(s)]);
  let words = null;
  const known = (w) => COMMON.has(w) || (words ??= new Set(all.map((x) => x[1]).join('\n').toLowerCase().match(/[a-z]{5,}/g) || [])).has(w);
  const shifted = (t) => (t.match(/[$-\]]{5,}/g) || []).some((w) => {
    const m = /^[^A-Za-z]?([A-Z]?[a-z]{4,})[^A-Za-z]?$/.exec(up29(w));
    return !!m && m[1].length >= 5 && known(m[1].toLowerCase());
  });
  const token = (t) => (t.match(TOKEN) || []).some((w) => (up29(w).match(/[a-z]+/g) || []).some((x) => SHORT.has(x)));
  const bad = all.filter(([, t]) => shifted(t) || (ANY.test(t) && (LOST.some((r) => r.test(t)) || token(t)))).map(([k]) => k);
  return bad.length ? all.filter(([k, t]) => bad.includes(k) || ANY.test(t)).map(([k]) => k) : [];
}

/** Stray characters of a readable text: Windows-1252 punctuation restored, other control characters dropped (a space between two words). */
export const cleanText = (t) => (ANY.test(t) ? t.replace(/[\x80-\x9f]/g, (c) => CP1252[c] || c)
  .replace(new RegExp(`(?<=[^ \\t\\n\\r\\f])[${U}]+(?=[^ \\t\\n\\r\\f])`, 'g'), ' ').replace(new RegExp(`[${U}]`, 'g'), '') : t);
export const cleanSections = (sections) => Object.fromEntries(Object.entries(sections).map(([k, s]) => [k, typeof s === 'string' ? cleanText(s)
  : s && typeof s === 'object' ? { ...s, ...(s.text ? { text: cleanText(s.text) } : {}), ...(s.tables ? { tables: s.tables.map(cleanText) } : {}) } : s]));

/** The same sections with the scrambled ones emptied, marked missing, and saying why. */
export function withhold(sections, names) {
  return Object.fromEntries(Object.entries(sections).map(([k, s]) => [k, names.includes(k) ? { ...(s.title ? { title: s.title } : {}), text: '', missing: true, withheld: WITHHELD } : s]));
}
