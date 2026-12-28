// Which EU marketing authorisation does a product-information PDF belong to?
// Reads the number from section 8 of the SmPC and compares it with the one the
// Union Register gives for the medicine (`eu` in ema-medicines.json). The why,
// and the source of `eu`, are explained in eu_registration.py, whose judge() and
// watermark_run() are mirrored here (shared cases: registration-cases.json).
// Also: the Commission's own annex, for when EMA serves another authorisation's PDF.

const NUMBER = /EU\s*\/\s*1\s*\/\s*(\d{2})\s*\/\s*(\d{3,4})(?!\d)/g;
const SECTION8 = /^[ \t]*8\.[ \t]+MARKETING AUTHORI[SZ]ATION NUMBER[\s\S]*?(?=^[ \t]*9\.[ \t]+DATE OF FIRST|$(?![\s\S]))/gim;
const numbersIn = (t) => [...new Set([...t.matchAll(NUMBER)].map((m) => `EU/1/${m[1]}/${String(+m[2]).padStart(3, '0')}`))];

/** Numbers of section 8 (every presentation); of the whole text when section 8 yields none. */
export function euNumbers(text) {
  const cut = text.search(/^\s*ANNEX II\b/m);
  const annexI = cut > 0 ? text.slice(0, cut) : text;
  const own = numbersIn((annexI.match(SECTION8) || []).join('\n'));
  return own.length ? own : numbersIn(text);
}
export const serial = (n) => { const m = /^EU\/1\/\d{2}\/(\d{3,4})(?!\d)/.exec(n || ''); return m ? +m[1] : null; };
export const nameKey = (s) => String(s || '').normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase()
  .replace(/\((?:previously|in italy)[^)]*\)+/g, '').replace(/[^a-z0-9]/g, '');

const STAMP = 'medicinalproductnolongerauthorised';
export const WATERMARK_MIN = 14, WATERMARK_GAP = 12;
export function watermarkRun(text) {
  if (/medicinal\s+product\s+no\s+longer\s+authori[sz]ed/i.test(text || '')) return 99;
  const ends = new Map();
  let best = 0, i = 0;
  for (const line of String(text || '').split('\n')) {
    const w = line.trim().split(/\s+/).filter(Boolean);
    for (const raw of w.length < 2 ? w : [w[0], w[w.length - 1]]) {
      const x = raw.toLowerCase();
      if (x.length > 5 || !STAMP.includes(x)) continue;
      i++;
      const next = [];
      for (let p = STAMP.indexOf(x); p >= 0; p = STAMP.indexOf(x, p + 1)) {
        const prev = ends.get(p + x.length);
        const n = x.length + (prev && i - prev[1] <= WATERMARK_GAP ? prev[0] : 0);
        next.push([p, [n, i]]);
        if (n > best) best = n;
      }
      for (const [p, v] of next) ends.set(p, v);
    }
  }
  return best;
}

/** EMA product numbers of authorised medicines whose name an ended authorisation also has. */
export function reissued(data) {
  const ended = new Map();
  for (const g of data.gone || []) if (g.d) { const k = nameKey(g.n); ended.set(k, [...(ended.get(k) || []), g.num]); }
  return new Set((data.authorised || []).filter((m) => (ended.get(nameKey(m.n)) || []).some((n) => n !== m.num)).map((m) => m.num));
}
export const labelText = (doc) => Object.values(doc.sections || {}).map((s) => s?.text || '').join('\n');
export const BAD = new Set(['mismatch', 'watermark', 'predates', 'nonumber']);

/** {state, why} — numbers: read from the text (null = never recorded). */
export function judge(med, doc, numbers, isReissued = false, text = labelText(doc)) {
  if (watermarkRun(text) >= WATERMARK_MIN) return { state: 'watermark', why: 'the document is stamped "Medicinal product no longer authorised"' };
  const want = serial(med.eu);
  if (numbers?.length && want !== null) {
    if (numbers.some((n) => serial(n) === want)) return { state: 'match', why: '' };
    return { state: 'mismatch', why: `section 8 names ${numbers.join(', ')}, this authorisation is ${med.eu}` };
  }
  let dated = [doc.emaUpdated, doc.sourceModified].map((x) => String(x || '').slice(0, 10)).sort().pop();
  if (isReissued && !numbers?.length && !dated) dated = String(doc.retrieved || '').slice(0, 10); // fetched before this authorisation existed
  if (dated && med.d && dated < med.d) return { state: 'predates', why: `the document is of ${dated}, the authorisation of ${med.d}` };
  if (numbers && !numbers.length && med.eu) return { state: 'nonumber', why: `no EU number in the document, this authorisation is ${med.eu}` };
  return { state: 'unknown', why: '' };
}

// ---- the Commission's annex ---------------------------------------------------
const REGISTER = 'https://ec.europa.eu/health/documents/community-register';
export const registerPage = (eu) => `${REGISTER}/html/h${serial(eu)}.htm`;
/** Newest decision with an English annex on a register product page: {url, date, decision}, or null. */
export function latestAnnex(html, eu) {
  const line = (html || '').split('\n').find((l) => l.startsWith('{"type":"eu_num"'));
  if (!line || !line.includes(`"${eu}"`) || !/"status_name":"ACTIVE"/.test(html)) return null;
  const m = /var dataSet_proc = (\[[\s\S]*?\]);\s*$/m.exec(html);
  let rows; try { rows = JSON.parse(m[1].replace(/[\x00-\x1f]/g, ' ')); } catch { return null; }
  const hit = rows.filter((r) => /^\d+$/.test(r.id) && /^\d{4}-\d{2}-\d{2}$/.test(r.decision?.date || '') && (r.files_anx || []).some((f) => f.code === 'en'))
    .sort((a, b) => (a.decision.date < b.decision.date ? -1 : a.decision.date > b.decision.date ? 1 : a.id - b.id)).pop();
  if (!hit) return null;
  const { date, number } = hit.decision;
  return { url: `${REGISTER}/${date.slice(0, 4)}/${date.replace(/-/g, '')}${hit.id}/anx_${hit.id}_en.pdf`, date, decision: number ? `C${number}` : null };
}
