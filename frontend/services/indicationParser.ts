/**
 * Structured indication parsing.
 *
 * Turns the free-text approved indication into a handful of typed facets a
 * clinician scans in a second: biomarker, line of therapy, disease setting,
 * regimen, population.
 *
 * Design rules (after external reviews found meaning reversals and merged
 * indications):
 *  1. NEGATION is respected. "non-metastatic", "not previously treated",
 *     "without …", "excluding …" never yield the positive facet; where the
 *     negated form is itself informative (non-metastatic) it is shown as such.
 *     An exclusion clause ("excluding patients whose tumours have a PD-L1
 *     TPS ≥ 50%") negates everything it governs, to the end of that clause.
 *  2. NUMERIC OPERATORS are preserved. "PD-L1 TPS <1%" is shown with "<", not
 *     silently turned into "≥1".
 *  3. Alterations are bound to the gene actually named ("HER2 exon 20
 *     insertion" is not an EGFR facet).
 *  4. MULTIPLE INDICATIONS stay separate. Bullets, numbered items and line
 *     breaks split the text — and so do the traces of formatting lost in
 *     extraction: a period or heading glued to the next capitalised word, a
 *     list whose items start in lowercase after a colon or a period. A stem
 *     such as "X as monotherapy is indicated for:" is carried into each of
 *     its items so no item loses its regimen or population.
 *  5. UNCERTAIN passages are flagged, not summarised. When a passage still
 *     looks like several indications (two "indicated" statements, or an
 *     early-stage and a metastatic setting side by side), it is returned with
 *     `uncertain` set and the caller must show the full text instead of
 *     badges.
 * It remains a reading aid: the caller always shows the full text and the
 * reader verifies against the SmPC / label.
 */

export type FacetGroup = 'Biomarker' | 'Line' | 'Setting' | 'Regimen' | 'Population';

export interface Facet {
  group: FacetGroup;
  label: string;
}

/** Facets for one indication passage, with the passage they were derived from. */
export interface IndicationFacetGroup {
  clause: string;
  facets: Facet[];
  /**
   * Set when the passage very likely holds more than one indication whose
   * boundaries could not be recovered. The facets are still returned for
   * diagnostics, but must not be shown as one set of badges.
   */
  uncertain?: string;
  /**
   * The presentations ("2.5 mg film-coated tablets") whose section of the label
   * carries this passage, when the label states its indications per presentation.
   */
  presentations?: string[];
}

type Negated = (index: number) => boolean;

// Negating context immediately before a match: "non-metastatic", "not
// previously treated", "no prior …", "without …", "excluding …", "other than …".
// A negating word may govern a short list: "no EGFR, ALK or ROS1 aberrations",
// "no sensitising EGFR mutations or ALK positive mutations" — every item is negated.
const LIST = String.raw`(?:[\w-]+,?\s+(?:(?:or|and)\s+)?){0,4}`;
const NEGATION_BEFORE = new RegExp(String.raw`(?:\bnon[\s-]?|\bnot\s+(?:\w+[\s-]+){0,3}|\bno\s+${LIST}|\bwithout\s+${LIST}|\bexcluding\s+|\bother\s+than\s+|\babsence\s+of\s+|\bnegative\s+for\s+${LIST}|\bfree\s+(?:of|from)\s+|\bineligible\s+for\s+)$`);

const isNegatedBefore = (t: string, index: number): boolean =>
  NEGATION_BEFORE.test(t.slice(Math.max(0, index - 60), index));

// An exclusion clause negates everything it governs: up to the end of the
// sentence, a semicolon, a closing bracket, or a comma that resumes the main
// statement (", for the treatment of …").
const EXCLUSION_START = /\b(?:excluding|except(?:\s+for|\s+in)?|other\s+than|but\s+not|not\s+including|with\s+the\s+exception\s+of)\b/g;
const EXCLUSION_END = /[.;)]|,\s+(?:for|in|as|when|to|at|after|before|following|and\s+for|or\s+for)\b/;

const exclusionSpans = (t: string): Array<[number, number]> => {
  const spans: Array<[number, number]> = [];
  const g = new RegExp(EXCLUSION_START.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = g.exec(t))) {
    const from = m.index + m[0].length;
    const end = t.slice(from).search(EXCLUSION_END);
    spans.push([m.index, end < 0 ? t.length : from + end]);
  }
  return spans;
};

/** First occurrence of `re` that is not negated; returns its index or -1. */
const findPositive = (t: string, re: RegExp, negated: Negated): number => {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m: RegExpExecArray | null;
  while ((m = g.exec(t))) {
    if (!negated(m.index)) return m.index;
    if (m.index === g.lastIndex) g.lastIndex++;
  }
  return -1;
};
/** True when `re` occurs somewhere directly after a negating word ("non-", "without …"). */
const findNegated = (t: string, re: RegExp): boolean => {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m: RegExpExecArray | null;
  while ((m = g.exec(t))) {
    if (isNegatedBefore(t, m.index)) return true;
    if (m.index === g.lastIndex) g.lastIndex++;
  }
  return false;
};

// --- Splitting the text into indication passages ------------------------------

// A short line without any statement word is a heading ("Sickle cell disease",
// "Non-small cell lung cancer (NSCLC)") that belongs to the passage after it.
const STATEMENT_WORDS = /\b(indicated|indication|treatment|treat|treating|therapy|therapies|prevention|prevent|preventing|prophylaxis|management|immunisation|immunization|vaccination|diagnosis|diagnostic|imaging|relief|reduction|control|use|used)\b/i;
const looksLikeHeading = (s: string, next?: string): boolean => {
  const words = s.split(/\s+/).length;
  if (words > 8 || !/[A-Za-z]{3}/.test(s) || /[.:;]$/.test(s) || /^see\b/i.test(s) || /\bindicated\b/i.test(s)) return false;
  if (!STATEMENT_WORDS.test(s)) return true;
  // "Adjuvant treatment of melanoma" directly before "X is indicated …" is a heading too.
  return words <= 6 && !!next && /\bindicated\b/i.test(next);
};

// An explanatory sentence between or after the indications ("Prior
// chemotherapy must have included …", "Continued approval may be contingent
// …", "The safety and efficacy in children have not been established"): not an
// indication, so it neither gets the list stem nor yields facets.
const NOTE_PHRASES = /\b(?:not been established|not been studied|not been evaluated|no data|limited data|experience[^.]{0,60} is limited|not for use|continued approval|not recommended)\b/i;
const NOTE_START = /^(?:\S+\s+){0,7}(?:must|should|may|cannot)\b|^(?:for (?:study|further|the) results|see |refer to |please |note[:\s]|relative to|compared (?:to|with)|the (?:efficacy|safety)|efficacy|safety|clinical benefit)/i;
// A note that states how the medicine is given ("may be used as monotherapy
// or in combination with MTX") also carries its regimen.
const REGIMEN_NOTE = /\b(?:may|can|should) be (?:used|given|administered|initiated|combined)\b/i;
export const isNote = (s: string): boolean =>
  /^limitations? of use\b/i.test(s) || (/^[A-Z]/.test(s) && !/\bindicated\b/i.test(s) && (NOTE_PHRASES.test(s) || NOTE_START.test(s)));

// Re-attach the fragments that the split produced: headings go in front of the
// passage they introduce, and a list stem ("X as monotherapy is indicated
// for:") is repeated in front of each of its items — a sub-stem ("in
// combination with:") on top of it — so an item never loses the regimen or
// population stated once for the whole list.
export interface Passage { text: string; note: boolean; presentation?: string }

const BULLET = /^[•\-–]\s*/;

const joinFragments = (rawPieces: string[]): Passage[] => {
  const out: Passage[] = [];
  let base: string | null = null; // the statement that opens the list
  let sub: string | null = null; // a sub-heading inside the list
  let heading: string | null = null;
  const withHeading = (s: string): string => {
    const r = heading ? `${heading}: ${s}` : s;
    heading = null;
    return r;
  };
  const stem = (): string | null => [base, sub].filter(Boolean).join(' ') || null;
  const pieces = rawPieces
    .map((raw) => ({ text: raw.replace(BULLET, '').trim(), bullet: BULLET.test(raw) }))
    .filter((p) => p.text);
  const notes = pieces.map((p) => isNote(p.text));
  const nextItem = (i: number): { text: string; bullet: boolean } | undefined => {
    for (let j = i + 1; j < pieces.length; j++) if (!notes[j]) return pieces[j];
    return undefined;
  };
  pieces.forEach(({ text: p, bullet }, i) => {
    if (notes[i]) {
      out.push({ text: p, note: true });
      return;
    }
    const next = nextItem(i);
    const lower = /^[a-z]/.test(p);
    const statement = !lower && /\bindicated\b/i.test(p);
    // The next piece is a list item when it starts in lowercase or carries a
    // bullet — unless it is a complete statement of its own ("• X is indicated
    // for …"), which stands alone.
    const nextIsItem = !!next && (/^[a-z]/.test(next.text) || (next.bullet && !/\bindicated\b/i.test(next.text)));
    // A stem ends with a colon, or is a statement / fragment whose next piece
    // is a list item (the colon was lost). An item never is one.
    const isStem = /:$/.test(p) || (!lower && !bullet && nextIsItem && (statement || !/[.;]$/.test(p)));
    if (isStem) {
      if (statement || !base) { base = withHeading(p); sub = null; }
      else sub = p;
      return;
    }
    if (!lower && !bullet && looksLikeHeading(p, next?.text)) {
      heading = heading ? `${heading} · ${p}` : p;
      return;
    }
    const st = stem();
    if (st && (lower || (bullet && !statement) || !statement)) {
      out.push({ text: withHeading(`${st} ${p}`), note: false });
      return;
    }
    if (statement) { base = null; sub = null; } // a complete statement ends the list
    out.push({ text: withHeading(p), note: false });
  });
  if (heading) out.push({ text: heading, note: false });
  return out;
};

// Lost period before a new statement that opens with the product name
// ("… ALK positive mutations Keytruda as monotherapy is indicated for …"): a
// line break unless the word before is a function word of the same sentence.
const FUNCTION_WORDS = new Set(['in', 'for', 'with', 'of', 'and', 'or', 'to', 'as', 'by', 'on', 'at', 'from', 'than', 'receiving', 'including', 'the', 'a', 'an']);
// Lost period before a new statement that opens with the product name.
// Rule 1 — a Title-case name after a lowercase word or a bracket, in any
// construction ("… ALK positive mutations Keytruda as monotherapy is
// indicated …"). Rule 2 — the name as the subject ("… Transplant PROGRAF ® is
// indicated", "… (CSPC) ZYTIGA is a CYP17 inhibitor indicated …", "Psoriatic
// Arthritis Enbrel is indicated"): US labels repeat every indication in their
// highlights, so the name may also follow a capitalised heading word.
const BRAND_AFTER_LOWER = /\b([a-z]+|\))[ \t]+(?=[A-Z][\w-]+[^.\n;:]{0,100}?\b(?:is|are) (?:[\w()/-]+ ){0,6}?indicated\b)/g;
const BRAND_AS_SUBJECT = /\b([A-Za-z]+|\))[ \t]+(?=[A-Z][\w-]{2,}(?: [A-Z][A-Z0-9-]{2,})?(?: [®™])?(?:,| is | are )[^.\n;:]{0,100}?\bindicated\b)/g;
const breakBefore = (m: string, before: string): string => (FUNCTION_WORDS.has(before.toLowerCase()) ? m : `${before}\n`);
const splitBrandStatements = (t: string): string =>
  t.replace(BRAND_AFTER_LOWER, breakBefore).replace(BRAND_AS_SUBJECT, (m, before: string, offset: number, whole: string) => {
    if (FUNCTION_WORDS.has(before.toLowerCase())) return m;
    if (/^[a-z]/.test(before) || before === ')') return `${before}\n`;
    // A capitalised word before the name splits only when it ends a heading
    // of two or more words ("Psoriatic Arthritis Enbrel is indicated"), never
    // a two-word product name ("Palbociclib Viatris is indicated").
    const line = whole.slice(whole.lastIndexOf('\n', offset) + 1, offset + before.length);
    return line.trim().split(/\s+/).length >= 2 ? `${before}\n` : m;
  });

// US label boilerplate that only gets in the way of sentence boundaries: the
// section header, highlight cross-references "( 1.2 , 14.3 )" and
// "[see Clinical Studies (14)]", and numbered sub-headings "1.1 Melanoma".
const stripUsBoilerplate = (t: string): string =>
  t
    .replace(/^\s*(?:1\s+)?INDICATIONS AND USAGE\s*/i, '')
    .replace(/\[see [^\]]*\]/gi, '')
    .replace(/\(\s*\d+(?:\.\d+)?(?:\s*,\s*\d+(?:\.\d+)?)*\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s(?=\d\.\d{1,2}\s+[A-Z][a-z])/g, '\n');

// Split a label's indication text into its individual indication passages:
// bullets, numbered items, line breaks, sentence boundaries — and the traces
// of formatting lost in extraction.
export const splitPassages = (text: string): Passage[] => {
  const t = splitBrandStatements(
    stripUsBoilerplate(text)
      .replace(/\r/g, '')
      .replace(/[•●▪◦]/g, '\n• ')
      // Roman-numeral items ("in:i. Neonates … season.ii. Children …").
      .replace(/(?<=^|[.:;]\s*)(?:i{1,3}|iv|vi{0,3})\.\s+(?=[A-Z•])/g, '\n• ')
      // Numbered items ("… resection. 2. Treatment of …") — only after a
      // sentence end, so "CPS ≥ 10. Head and neck …" keeps its number.
      .replace(/(?<=[.:;])\s(?=\(?\d{1,2}[.)]\s+[A-Z])/g, '\n')
      // Lost line break 1: a period glued to the next sentence's capital
      // ("regimens.HER2-low", "immunotherapy.Gastric cancer"). A lowercase
      // letter, digit, ")" , "%" or an acronym (NSCLC) must precede the
      // period, so "U.S." and "2.5" are untouched.
      .replace(/(?<=[a-z0-9)\]%]|[A-Z]{3,})\.(?=[A-Z])/g, '.\n')
      // Lost line break 2: a heading glued to the next Capitalised word
      // ("cancerEnhertu", "(NSCLC)Enhertu"). The word before must be
      // lowercase from its start, so CamelCase names (NovoRapid), "eGFR" and
      // "mRNA" are untouched.
      .replace(/(?<=\b[a-z]{3,}|\))(?=[A-Z][a-z]{2,}\b)/g, '\n')
      // … and a heading glued to an acronym ("Breast cancerHER2-positive …").
      .replace(/(?<=\b[a-z]{3,})(?=[A-Z]{2,}\d?[\s-])/g, '\n')
      // Lost list markers: a sentence never starts in lowercase after a
      // period or a colon unless a bullet was dropped ("… is indicated for:
      // the adjuvant treatment … (see section 5.1). the treatment of …").
      // Abbreviations such as "e.g." and "i.e." are excluded.
      .replace(/(?<!\b(?:e\.g|i\.e|etc|vs|approx|incl|excl|resp|cf|ca|no|min|max|fig|ref))([.:])\s+(?=[a-z])/g, '$1\n')
      // A list item that follows a closing bracket without any marker
      // ("… (see section 5.1) the treatment of metastatic …").
      .replace(/\)\s+(?=the (?:(?:adjuvant|neoadjuvant|first[\s-]?line|second[\s-]?line|maintenance|symptomatic|long-term|short-term) )?(?:treatment|prevention|prophylaxis|management|reduction|relief) of\b)/g, ')\n')
      // Sentence boundaries ("… in adults. Keytruda as monotherapy …").
      .replace(/(?<=[a-z0-9)\]%]|[A-Z]{3,})\s?\.\s+(?=[A-Z•])/g, '.\n'),
  );
  const pieces = t
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return joinFragments(pieces).filter((p) => p.text.length > 12);
};

// A label that covers several strengths repeats section 4.1 for each of them,
// under a "▸ Eliquis 5 mg film-coated tablets" line. That line is a boundary: a
// passage never runs from one presentation into the next, and a list stem or
// heading of one never reaches the other. (Without it the paediatric passage of
// the 2.5 mg tablet swallowed the "Adults" heading of the 5 mg tablet.)
const splitPresentations = (text: string): { presentation?: string; body: string }[] => {
  if (!text.includes('▸')) return [{ body: text }];
  return text.split(/\s*(?=▸)/).filter((s) => s.trim()).map((s) => {
    const m = s.match(/^▸[ \t]*([^\n]+)\n([^]*)$/);
    // No line break after the name (flattened text): the end of the name is unknown.
    return m ? { presentation: m[1].trim(), body: m[2] } : { body: s.replace(/^▸\s*/, '') };
  });
};

const splitAll = (text: string): Passage[] =>
  splitPresentations(text).flatMap(({ presentation, body }) =>
    splitPassages(body).map((p) => (presentation ? { ...p, presentation } : p)));

/** The indication passages as plain text (explanatory notes included). */
export const splitIndicationClauses = (text: string): string[] => splitAll(text).map((p) => p.text);

// --- Facets of one passage ------------------------------------------------------

// A prior-treatment phrase, not the treatment setting: "completing adjuvant
// chemotherapy", "after adjuvant therapy", "prior adjuvant …".
const HISTORY_BEFORE = /(?:prior|previous|previously|completing|completed|after|following|during|received)\s+(?:[\w,]+[\s-]+){0,3}\(?$/;

// A hyphen that kept the space of a line break ("first- line", "non- metastatic")
// hides the keyword — or, worse, its negation. A hanging hyphen before "and" /
// "or" ("pre- and post-menopausal") is left alone.
const joinHyphens = (t: string): string => t.replace(/([A-Za-z0-9])- +(?!(?:and|or|to)\b)(?=[A-Za-z])/g, '$1-');

// --- Population: age limits -----------------------------------------------------

const UNIT = String.raw`(days?|weeks?|months?|years?)`;
const NUM = String.raw`(\d{1,3}|one|two|three|four|five|six|twelve|eighteen)`;
const WORD_NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, twelve: 12, eighteen: 18 };
const num = (s: string): number => WORD_NUM[s] ?? parseInt(s, 10);
const inYears = (n: number, unit: string): number => (/^day/.test(unit) ? n / 365 : /^week/.test(unit) ? n / 52 : /^month/.test(unit) ? n / 12 : n);
const OF_AGE = String.raw`(?:\s*-?\s*(?:of age|old|in age))`;
const PEOPLE = String.raw`(?:adults?|children|child|patients?|adolescents?|infants?|neonates?|toddlers?|women|men|females?|males?|girls?|boys?|individuals|persons|people|subjects|population|paediatrics?|pediatrics?|aged?|ages)`;

interface AgeLimit { index: number; end: number; min?: number; max?: number; label: string }

// "12 years and older" / "from 28 days to less than 18 years of age" /
// "< 18 years of age". A number of years is an age only when the text says so
// ("of age", "aged", "and older", or a word for people right before it) — a
// duration ("up to 2 years", "≥ 6 months after surgery") is not.
const ageLimits = (t: string): AgeLimit[] => {
  const out: AgeLimit[] = [];
  const taken: Array<[number, number]> = [];
  const scan = (re: string, make: (m: RegExpExecArray) => Omit<AgeLimit, 'index' | 'end'> | null) => {
    const g = new RegExp(re, 'g');
    let m: RegExpExecArray | null;
    while ((m = g.exec(t))) {
      const [from, to] = [m.index, m.index + m[0].length];
      if (taken.some(([a, b]) => from < b && to > a)) continue;
      const made = make(m);
      if (!made) continue;
      taken.push([from, to]);
      out.push({ index: from, end: to, ...made });
    }
  };
  const unitOf = (n: string, u: string) => (num(n) === 1 ? u.replace(/s$/, '') : u.replace(/s?$/, 's'));
  const peopleBefore = (i: number): boolean => new RegExp(String.raw`\b${PEOPLE}[\s(,:]*(?:who are |between |from |with )?$`).test(t.slice(Math.max(0, i - 40), i));

  // Range: "6 months to 11 years", "from 28 days to less than 18 years", "≥1 to <18 years", "birth to less than 18 years".
  scan(String.raw`(?:(?:≥|>=|from|between|aged?)\s*)*(?:${NUM}\s*${UNIT}?${OF_AGE}?|(birth))\s*(?:to|-|–|and|through|until|up to)\s*(?:and including\s*)?(<|less than|under|below)?\s*${NUM}\s*${UNIT}(${OF_AGE})?`, (m) => {
    const [, lo, loUnit, birth, below, hi, hiUnit, ofAge] = m;
    if (!ofAge && !/age/.test(m[0]) && !peopleBefore(m.index)) return null;
    const u = loUnit || hiUnit;
    const min = birth ? 0 : inYears(num(lo), u);
    const max = inYears(num(hi), hiUnit);
    if (max <= min) return null;
    const a = birth ? 'birth' : loUnit && unitOf(lo, loUnit) !== unitOf(hi, hiUnit) ? `${num(lo)} ${unitOf(lo, loUnit)}` : `${num(lo)}`;
    return { min, max, label: `Age ${a} to ${below ? '<' : ''}${num(hi)} ${unitOf(hi, hiUnit)}` };
  });
  // Open upwards: "12 years (of age) and older", "over 60 years of age", "≥ 65 years".
  scan(String.raw`(≥|>=|>|at least|from(?: the age of)?|over|above|older than|aged?)?\s*${NUM}\s*${UNIT}${OF_AGE}?\s*(?:\(?\s*(?:and|or)\s+(?:older|above|over|greater|up|upwards?|onwards?)\b)`, (m) =>
    ({ min: inYears(num(m[2]), m[3]), label: `Age ≥${num(m[2])} ${unitOf(m[2], m[3])}` }));
  scan(String.raw`(≥|>=|>|at least|from(?: the age of)?|over|above|older than|greater than)\s*${NUM}\s*${UNIT}(${OF_AGE})?`, (m) => {
    if (!m[4] && !/age/.test(m[0]) && !peopleBefore(m.index)) return null;
    return { min: inYears(num(m[2]), m[3]), label: `Age ${/^(?:>|over|above|older|greater)/.test(m[1]) && m[1] !== '>=' ? '>' : '≥'}${num(m[2])} ${unitOf(m[2], m[3])}` };
  });
  // "aged 55 or over" — years understood.
  scan(String.raw`\baged?\s*(\d{2})\s*(?:and|or)\s+(?:older|above|over)\b`, (m) => ({ min: num(m[1]), label: `Age ≥${m[1]} years` }));
  // Open downwards: "less than 18 years of age", "up to and including 25 years of age", "≤ 6 years of age", "11 years and younger".
  scan(String.raw`(<|≤|<=|less than|under|below|younger than|up to(?: and including)?|until)\s*(?:the age of\s*)?${NUM}\s*${UNIT}(${OF_AGE})?`, (m) => {
    if (!m[4] && !/age/.test(m[0]) && !peopleBefore(m.index)) return null;
    return { max: inYears(num(m[2]), m[3]), label: `Age ${/^(?:≤|<=|up to|until)/.test(m[1]) ? '≤' : '<'}${num(m[2])} ${unitOf(m[2], m[3])}` };
  });
  return out;
};

// An age that is one example in a list of risk factors ("one or more risk
// factors, such as prior stroke; age ≥ 75 years; hypertension"), or that dates
// the disease ("onset before 6 months of age"), says nothing about who may be
// treated.
const AGE_NOT_POPULATION = /\b(?:risk factors?|such as|e\.g\.|for example|at least (?:one|two|1|2) of|one or more of|due to (?:their )?age|following (?:criteria|characteristics|conditions))\b[^.]*$|\b(?:onset|symptoms?|born|gestation\w*|diagnos(?:ed|is) (?:at|before|by|under|prior to)|to protect infants)\b[^.;,]{0,40}$/;
// Weeks of pregnancy ("at least 32 weeks gestational age"), a time after an
// event ("at least one week after transplantation"), and an age that is only one
// of several alternatives ("75 years or older, or who have comorbidities …").
const NOT_AN_AGE_LIMIT = /^[\s)]*(?:(?:of )?gestation|post-?\s?menstrual|(?:after|before|prior|following|since|from)\b|,?\s*or\s+(?:who|ineligible|are|have|with)\b)/;

const parseClause = (rawText: string): Facet[] => {
  const text = joinHyphens(rawText);
  // "eGFR" is kidney function, not the EGFR gene — keep it from the gene rules.
  // "≥ 50% tumour proportion score (TPS)" / "a ≥ 1% TPS" put the threshold BEFORE the
  // score word; rewrite to "tps ≥ 50%" so one PD-L1 rule reads both orders.
  const t = text.replace(/\beGFR\b/g, 'kidney-filtration').toLowerCase()
    .replace(/(≥|>=|≤|<=|<|>)\s*(\d{1,3})\s*%\s*(?:tumou?r\s+)?proportion score\s*\((tps)\)/g, '$3 $1 $2%')
    .replace(/(≥|>=|≤|<=|<|>)\s*(\d{1,3})\s*%\s*(tps|cps)\b/g, '$3 $1 $2%');
  const spans = exclusionSpans(t);
  const negated: Negated = (i) => isNegatedBefore(t, i) || spans.some(([s, e]) => i > s && i < e);
  const out: Facet[] = [];
  const add = (group: FacetGroup, label: string) => {
    if (!out.some((f) => f.group === group && f.label === label)) out.push({ group, label });
  };
  const has = (re: RegExp) => findPositive(t, re, negated) >= 0;

  // --- Disease setting (negation-aware) ---
  // "metastatic disease who have undergone complete resection" is an adjuvant
  // (resected) setting, not metastatic disease under treatment.
  const metastatic = findPositive(t, /\bmetastatic\b(?![^.]{0,80}?\b(?:complete(?:ly)? resect|undergone (?:complete )?resection|resected)\b)/, negated) >= 0;
  if (metastatic) add('Setting', 'Metastatic');
  else if (!has(/\bmetastatic\b/) && findNegated(t, /\bmetastatic\b/)) add('Setting', 'Non-metastatic');
  if (has(/locally advanced/)) add('Setting', 'Locally advanced');
  else if (has(/\badvanced\b/)) add('Setting', 'Advanced');
  if (has(/\bunresectable\b/)) add('Setting', 'Unresectable');
  else if (has(/\bresectable\b/)) add('Setting', 'Resectable');
  if (has(/\brecurrent\b/)) add('Setting', 'Recurrent');
  // "(neo)adjuvant" is a setting only when it is not part of a treatment history.
  const settingNotHistory = (re: RegExp): boolean => {
    const g = new RegExp(re.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = g.exec(t))) {
      if (!negated(m.index) && !HISTORY_BEFORE.test(t.slice(Math.max(0, m.index - 48), m.index))) return true;
    }
    return false;
  };
  if (settingNotHistory(/\bneoadjuvant\b/)) add('Setting', 'Neoadjuvant');
  if (settingNotHistory(/\badjuvant\b/)) add('Setting', 'Adjuvant');
  if (has(/early[\s-]?stage/)) add('Setting', 'Early-stage');

  // --- Biomarker / molecular selection ---
  // Polarity matters: "HER2-negative" is the OPPOSITE of "HER2-positive".
  const near = (gene: string, word: string) => has(new RegExp(`${gene}[^.]{0,6}${word}`));

  // Alterations are bound to the gene named within the preceding 40 characters.
  const geneBefore = (index: number): string | null => {
    const back = t.slice(Math.max(0, index - 40), index);
    const m = back.match(/\b(egfr|her2|erbb2|met|kras|braf|alk)\b(?![^]*\b(?:egfr|her2|erbb2|met|kras|braf|alk)\b)/);
    if (!m) return null;
    return m[1] === 'erbb2' ? 'HER2' : m[1].toUpperCase();
  };
  const boundAlteration = (re: RegExp, short: string, defaultGene: string | null) => {
    const g = new RegExp(re.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = g.exec(t))) {
      if (negated(m.index)) continue;
      const gene = geneBefore(m.index) || defaultGene;
      add('Biomarker', gene ? `${gene} ${short}` : short);
    }
  };
  boundAlteration(/exon 20 insertion/, 'exon 20 ins', null);
  boundAlteration(/exon 19 deletion/, 'exon 19 del', 'EGFR');
  boundAlteration(/\bt790m\b/, 'T790M', 'EGFR');
  boundAlteration(/\bl858r\b/, 'L858R', 'EGFR');
  boundAlteration(/exon[\s-]?14(?:\s*\(metex14\))? skipping|\bmetex14\b/, 'exon 14 skipping', 'MET');
  if (has(/egfr[\s-]?wild[\s-]?type|wild[\s-]?type egfr/)) add('Biomarker', 'EGFR wild-type');
  else if (has(/\begfr\b/) && !out.some((f) => f.group === 'Biomarker' && f.label.startsWith('EGFR'))) add('Biomarker', 'EGFR');

  if (has(/\balk\b/)) add('Biomarker', 'ALK');
  if (has(/\bros1\b/)) add('Biomarker', 'ROS1');

  // HER2 (polarity-aware; a HER2-bound alteration already covers the gene)
  if (has(/(?:her2|erbb2)[^.]{0,20}?\bmutat/)) add('Biomarker', 'HER2 mutation');
  if (has(/her2[\s-]?low/)) add('Biomarker', 'HER2-low');
  else if (near('her2', 'negative') || near('erbb2', 'negative')) add('Biomarker', 'HER2-negative');
  else if (near('her2', 'positive') || near('erbb2', 'positive')) add('Biomarker', 'HER2-positive');
  else if (has(/\bher2\b|erbb2/) && !out.some((f) => f.group === 'Biomarker' && f.label.startsWith('HER2'))) add('Biomarker', 'HER2');

  if (has(/braf[\s-]?v600/)) add('Biomarker', 'BRAF V600');
  else if (has(/\bbraf\b/) && !out.some((f) => f.label.startsWith('BRAF'))) add('Biomarker', 'BRAF');

  if (has(/kras[\s-]?g12c/)) add('Biomarker', 'KRAS G12C');
  else if (has(/(?:kras|nras|\bras\b)[\s-]?wild[\s-]?type|wild[\s-]?type ras/)) add('Biomarker', 'RAS wild-type');
  else if (has(/\bkras\b/) && !out.some((f) => f.label.startsWith('KRAS'))) add('Biomarker', 'KRAS');

  if (has(/\bbrca(?:1|2|1\/2)?\b|gbrca/)) add('Biomarker', 'BRCA');

  // PD-L1 with the threshold AND its operator ("<1%" must never become "≥1").
  // A threshold inside an exclusion ("excluding … TPS ≥ 50%") is not a
  // selection criterion and yields no badge.
  {
    const re = /pd-?l1[^.]{0,40}?\b(cps|tps)\b\)?\s*(?:score\s*)?(?:of\s*)?(≥|>=|≤|<=|<|>|=|greater than or equal to|at least|less than|below|above|more than)?\s*(\d{1,3})\s*%?\s*(or more|or higher|or greater|and above|or less|or lower|and below)?/g;
    let pdl1: RegExpExecArray | null = null;
    let anyThreshold = false;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t))) {
      anyThreshold = true;
      if (!negated(m.index)) { pdl1 = m; break; }
    }
    if (pdl1) {
      const opWord = (pdl1[2] || '').trim();
      const tail = (pdl1[4] || '').trim();
      const op =
        /^(≥|>=|greater than or equal to|at least)$/.test(opWord) || /or more|or higher|or greater|and above/.test(tail) ? '≥'
        : /^(≤|<=)$/.test(opWord) || /or less|or lower|and below/.test(tail) ? '≤'
        : /^(<|less than|below)$/.test(opWord) ? '<'
        : /^(>|above|more than)$/.test(opWord) ? '>'
        : '';
      // CPS is a score (no unit); TPS/IC/TC are percentages — keep the notation the label uses.
      const score = pdl1[1].toUpperCase();
      add('Biomarker', `PD-L1 ${score} ${op}${pdl1[3]}${score === 'CPS' ? '' : '%'}`);
    } else if (!anyThreshold && has(/pd-?l1/)) add('Biomarker', 'PD-L1');
  }

  if (has(/\bmsi-?h\b|microsatellite instability[\s-]?high|mismatch[\s-]repair[\s-]deficien|dmmr/)) add('Biomarker', 'MSI-H / dMMR');
  if (has(/\bntrk\b|neurotrophic[^.]{0,20}fusion/)) add('Biomarker', 'NTRK fusion');
  if (has(/met[\s-]?exon[\s-]?14/) && !out.some((f) => f.label.startsWith('MET'))) add('Biomarker', 'MET exon 14');
  if (has(/\bret\b/)) add('Biomarker', 'RET');
  if (has(/\bflt3\b/)) add('Biomarker', 'FLT3');
  if (has(/\bidh1\b/)) add('Biomarker', 'IDH1');
  if (has(/\bidh2\b/)) add('Biomarker', 'IDH2');
  if (has(/\bfgfr\d?\b/)) add('Biomarker', 'FGFR');
  if (has(/pik3ca/)) add('Biomarker', 'PIK3CA');
  if (has(/\bbcma\b/)) add('Biomarker', 'BCMA');
  if (has(/\bcd19\b/)) add('Biomarker', 'CD19');
  if (has(/\bcd20\b/)) add('Biomarker', 'CD20');
  if (has(/philadelphia|bcr-?abl|\bph\+/)) add('Biomarker', 'Ph+ / BCR-ABL');
  if (has(/triple[\s-]?negative|\btnbc\b/)) add('Biomarker', 'Triple-negative');
  if (near('hormone receptor', 'negative') || has(/\bhr[\s-]?negative/) || near('estrogen receptor', 'negative') || near('oestrogen receptor', 'negative'))
    add('Biomarker', 'HR-negative');
  else if (near('hormone receptor', 'positive') || has(/\bhr[\s-]?positive/) || near('estrogen receptor', 'positive') || near('oestrogen receptor', 'positive'))
    add('Biomarker', 'HR-positive');
  // HLA restriction (TCR / cell therapies): keep the exact allele wording.
  const hla = t.match(/hla-?[ab]\*?\d{2}[^.]{0,140}?(?:positive|negative|excluded)/) || t.match(/hla-?[ab]\*?\d{2}(?::\d{2}p?)?/);
  if (hla) add('Biomarker', hla[0].toUpperCase().replace(/\s+/g, ' ').slice(0, 90));

  // --- Line of therapy ---
  if (has(/for (?:the )?first[\s-]?line|first[\s-]?line (?:treatment|therapy) of|as (?:a )?first[\s-]?line|in the first[\s-]?line setting|previously untreated|treatment[\s-]?na[iï]ve|newly diagnosed|(?:have|has) not (?:previously )?received/))
    add('Line', 'First-line / untreated');
  if (has(/for (?:the )?second[\s-]?line/)) add('Line', 'Second-line');
  if (has(/relapsed|refractory/)) add('Line', 'Relapsed/refractory');
  if (has(/\bmaintenance\b/)) add('Line', 'Maintenance');
  if (has(/disease progression|progressed on or after|previously treated with|(?:who have|after) received (?:at least )?(?:one|two|three|\d+)|after (?:at least )?(?:one|two|three|\d+) (?:prior|previous)|received (?:a |an )?prior|previously received|\bprior (?:systemic )?(?:therapy|therapies|treatment|chemotherapy|lines? of)\b|following (?:\w+[\s-]+){0,3}(?:chemotherapy|immunotherapy)\b/))
    add('Line', 'Previously treated');

  // --- Regimen ---
  if (has(/in combination with/)) add('Regimen', 'Combination');
  if (has(/as (?:a )?(?:monotherapy|single[\s-]?agent)|single agent|\bmonotherapy\b/)) add('Regimen', 'Monotherapy');

  // --- Population ---
  if (has(/\badults?\b/)) add('Population', 'Adults');
const limits = ageLimits(t).filter((a) => !negated(a.index) && !AGE_NOT_POPULATION.test(t.slice(0, a.index)) && !NOT_AN_AGE_LIMIT.test(t.slice(a.end)));
  // "Paediatric" needs the word, or an age range that ends in childhood. An open
  // lower limit ("patients 12 years and older") is shown as the limit it is: it
  // is neither a paediatric indication nor a statement about adults.
  if (has(/paediatric|pediatric|\bchild(?:ren)?\b(?![\s-]*bearing)|adolescent|(?<!protect )\binfants?\b|\bneonates?\b|\bneonatal\b(?! fc)|newborn|toddler/) || limits.some((a) => a.max !== undefined && a.max <= 18))
    add('Population', 'Paediatric');
  // "18 years and older" is what "adults" means; "less than 18 years" is what "paediatric" means.
  if (limits.some((a) => a.min === 18 && a.max === undefined)) add('Population', 'Adults');
  const shownLimits = [...new Set(limits.filter((a) => !(a.min === 18 && a.max === undefined) && !(a.min === undefined && a.max === 18)).map((a) => a.label))];
  if (shownLimits.length > 2) add('Population', 'Several age limits');
  else shownLimits.forEach((l) => add('Population', l));

  return out;
};

// --- Uncertainty gate -------------------------------------------------------------

const EARLY_SETTINGS = ['Adjuvant', 'Neoadjuvant', 'Early-stage', 'Non-metastatic', 'Resectable'];

// Indication statements ("X is indicated for", "an antibody indicated for") —
// not "as indicated by elevated CRP" or "chemotherapy is not yet clinically
// indicated", which are conditions inside one indication.
const STATEMENT_RE = /\b(?:is|are)(?: also| only)? indicated\b|\bindicated (?:for|in|as|to)\b/gi;
const countStatements = (s: string): number => {
  const g = new RegExp(STATEMENT_RE.source, 'gi');
  let n = 0;
  let m: RegExpExecArray | null;
  while ((m = g.exec(s))) {
    if (!/\bnot(?: yet)?(?: clinically)?\s*$/i.test(s.slice(Math.max(0, m.index - 25), m.index))) n++;
  }
  return n;
};

/** Why a passage must not be summarised as one set of badges, or undefined. */
const uncertainReason = (clause: string, facets: Facet[]): string | undefined => {
  const statements = countStatements(clause);
  if (statements >= 2) return `it contains ${statements} "indicated" statements`;
  const settings = new Set(facets.filter((f) => f.group === 'Setting').map((f) => f.label));
  if (settings.has('Metastatic') && EARLY_SETTINGS.some((s) => settings.has(s)))
    return 'it names both an early-stage and a metastatic setting';
  return undefined;
};

// Comparison key for "the same passage again". A population heading, the
// cross-references, case, spacing and punctuation do not count; numbers and
// operators do. The US highlights add what the medicine is ("X is a GLP-1
// receptor agonist indicated …") — that description is dropped, but only when it
// says nothing else: a disease heading or a combination partner before
// "indicated" makes it a different indication, and so does another product name
// (a vaccine variant, "subcutaneous formulation").
const POPULATION_HEADING = /^(?:adults?|(?:paediatric|pediatric) (?:population|patients)|children|adolescents)\s*:\s*/i;
const sameWording = (clause: string): string => {
  const c = clause.replace(POPULATION_HEADING, '');
  const at = c.search(/\bindicated\b/i);
  const opening = at > 0 ? c.slice(0, at) : '';
  const plain = at > 0 && /\b(?:is|are)\b/i.test(opening) && !/[:;,(]|\b(?:with|combination|monotherapy|agent|plus|after|following|for|in|alone|also|not)\b/i.test(opening);
  const name = opening.replace(/\b(?:is|are)\b[^]*$/i, '').replace(/[®™]|\bTM\b/g, '').replace(/\b(?:tablets?|capsules?)\b/gi, '');
  return (plain ? `${name} ${c.slice(at)}` : c)
    .toLowerCase()
    .replace(/\(?see (?:also )?sections?[^).]*\)?/g, '')
    .replace(/[^a-z0-9≥≤<>%=.]+/g, '')
    .replace(/\.(?!\d)/g, '');
};

/**
 * Parse an indication text passage by passage. Returns one group per passage
 * that yields facets, keeping population, setting, biomarker and regimen
 * together. A group with `uncertain` set must be shown as text, not badges.
 */
export const parseIndicationGroups = (text?: string): IndicationFacetGroup[] => {
  if (!text || !text.trim()) return [];
  const groups: IndicationFacetGroup[] = [];
  const seen = new Map<string, IndicationFacetGroup>();
  for (const { text: clause, note, presentation } of splitAll(text)) {
    // An explanatory note ("screening for HLA-B*57:01 should be performed",
    // "may be used as monotherapy or in combination with MTX") can carry a
    // biomarker requirement or a regimen, but no setting, line or population.
    const facets = note
      ? parseClause(clause).filter((f) => f.group === 'Biomarker' || (f.group === 'Regimen' && REGIMEN_NOTE.test(clause)))
      : parseClause(clause);
    if (!facets.length) continue;
    const uncertain = uncertainReason(clause, facets);
    // The same wording for the next strength (EU), or once in the highlights and
    // once in section 1 (US), is one passage: listed once, with every
    // presentation it applies to.
    const key = `${sameWording(clause)}|${facets.map((f) => f.label).sort().join('|')}`;
    const twin = seen.get(key);
    if (twin) {
      if (presentation && !twin.presentations?.includes(presentation)) twin.presentations = [...(twin.presentations || []), presentation];
      continue;
    }
    const group: IndicationFacetGroup = { clause, facets, ...(uncertain ? { uncertain } : {}), ...(presentation ? { presentations: [presentation] } : {}) };
    seen.set(key, group);
    groups.push(group);
  }
  return groups;
};

/** Flat facets — only safe when the text is a single, certain indication passage. */
export const parseIndication = (text?: string): Facet[] => {
  const groups = parseIndicationGroups(text);
  return groups.length === 1 && !groups[0].uncertain ? groups[0].facets : [];
};
