// Batch SmPC extractor — builds an offline, full-text Summary-of-Product-
// Characteristics comparison corpus for the whole EU authorised catalogue.
//
// For every authorised medicine in ema-medicines.json it derives the product-
// information PDF URL from the EPAR slug, downloads it ONCE (raw text is cached
// so re-parsing never re-downloads), and extracts the standardised QRD sections
// into one compact JSON per drug in smpc-data/ (committed source), plus a
// manifest. copy-data.mjs publishes these to public/data/smpc/ for the app to
// bundle — so the comparison works fully offline for any two EU medicines.
//
// Usage:
//   node scripts/smpc/extract-all.mjs            fetch missing + (re)parse all from cache
//   node scripts/smpc/extract-all.mjs 50         cap NEW downloads to 50 (parsing still runs on all cached)
//   REPARSE=1 node scripts/smpc/extract-all.mjs  re-parse every cached drug (after changing caps/reflow), no new fetch
//   FORCE=1 node scripts/smpc/extract-all.mjs    ignore cache, re-download everything
//   CHANGED_ONLY=1 node scripts/smpc/extract-all.mjs 200
//        weekly refresh (CI): EMA's EPAR document list (ema-feed.mjs — one
//        download, last_updated_date per product information) names the labels
//        EMA changed since our extract; only those (and medicines without an
//        extract yet) are downloaded and re-parsed, capped at 200 per run. As an
//        independent cross-check HEAD_SAMPLE (default 100) further labels, in
//        rotation, are asked directly for the PDF's Last-Modified, so the whole
//        corpus is re-verified every few months even if the list missed a change.
//        Without the list (download failed after retries and no last good copy
//        younger than 96 h, ema-feed.mjs) at most NOLIST_BUDGET (100) labels get
//        that HEAD check, in rotation; the rest are recorded unchecked with code
//        `nolist` and no request (26.11.2026 the old full sweep sent 1,565 HEADs,
//        EMA refused them and nothing was checked). A label is carried into the
//        next run as a direct check only when it was a refused rotating
//        cross-check (uncheckedWhy.origin 'sample'); everything else is judged by
//        EMA's list again once the list is back.
//        Every other label is kept exactly as it is — a label never disappears
//        because it was not checked; a run that stops early records the labels
//        it did not reach (index.unchecked, carried into the next run) and marks
//        itself incomplete. Each refreshed extract records sourceModified and
//        emaUpdated. Extracts of medicines no longer authorised are removed.
//
//        ORDER OF WORK (EMA's request allowance is the scarce resource): first
//        the labels EMA's list marks as changed, then medicines without an
//        extract, then direct checks carried over from earlier runs, last the
//        rotating sample. While carried-over checks are waiting the rotation
//        adds no new ones (HEAD_SAMPLE is the weekly total), so a backlog
//        shrinks instead of growing. HEAD_SAMPLE=0 = changed labels and
//        backlog only (the mid-week catch-up run).
//
//        RATE LIMITING (throttle.mjs): when EMA refuses a request its
//        Retry-After is respected, otherwise the wait doubles with every
//        refusal in a row (with jitter). A changed label whose download fails
//        gets a second try after the other changed labels. After
//        HEAD_REFUSAL_LIMIT (6) refused direct checks in a row the optional
//        checks are SUSPENDED for this run — recorded as unchecked with code
//        `suspended`, not asked again and again (16. and 23.11.2026: 32 and 47
//        refused HEADs used up the allowance, on 23.11. before any of the 39
//        changed labels had been fetched). Refused direct checks are otherwise
//        retried once after HEAD_RETRY_PAUSE_MS (60 s). What stays unchecked
//        is recorded with its cause (index.uncheckedWhy: HTTP status / timeout
//        / budget / suspended / abort, and the plan it was on) plus a
//        breakdown in index.incomplete, so that drift-report.mjs can tell a
//        refused cross-check from a real gap.
//
//        WHOSE LABEL IS IT (registration.mjs, 28.12.2026): brand, address and hash do
//        not say which authorisation a PDF belongs to — for the re-authorised
//        Aumseqa EMA still served the revoked product's PDF. Before a text is
//        ingested, the number in its section 8 is compared with the medicine's own
//        (`eu` in ema-medicines.json); a wrong number, EMA's "no longer authorised"
//        stamp, or a document older than the authorisation is refused
//        (index.rejected says why). A stored label is removed only when it fails the
//        same check itself. At the end every authorised medicine without a label,
//        for whatever reason, gets the annex of the Commission's latest decision
//        (Union Register) when its number fits.
//
//   Tests only: SMPC_ROOT=<dir> works on a copy of the data folder (its own
//   cache in <dir>/.smpc-cache), SLEEP_SCALE=0 skips the waiting.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { loadFeed, feedNewer, day } from './ema-feed.mjs';
import { parseRetryAfter, waitMs, createPacer, isBlock } from './throttle.mjs';
import { euNumbers, judge, BAD, reissued, registerPage, latestAnnex } from './registration.mjs';
import { scrambledSections, withhold, cleanSections } from './scrambled.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = process.env.SMPC_ROOT ? resolve(process.env.SMPC_ROOT) : join(here, '..', '..'); // frontend/ (tests: a temporary copy)
const OUT_DIR = join(root, 'smpc-data');                // committed per-drug JSON
const INDEX = join(root, 'smpc-index.json');            // committed manifest
const CACHE = process.env.SMPC_ROOT ? join(root, '.smpc-cache') : join(here, '.cache'); // gitignored raw-text cache

const PI = (slug) =>
  `https://www.ema.europa.eu/en/documents/product-information/${slug}-epar-product-information_en.pdf`;
// Renamed products carry a "-previously-<oldname>" tail in the EPAR slug that the
// product-information URL does not use — strip it.
const slugOf = (m) => ((m.url || '').split('/EPAR/')[1]?.trim() || '').replace(/-previously-.*$/, '');
const SLEEP_SCALE = Number.isFinite(parseFloat(process.env.SLEEP_SCALE)) ? Math.max(0, parseFloat(process.env.SLEEP_SCALE)) : 1; // tests: 0 = do not wait
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * SLEEP_SCALE));
const pacer = createPacer();                            // gap between requests to EMA's PDF server: widens after a refusal
// slug -> product-information URL named by EMA's document list (when it differs
// from the PI() pattern); filled by run() in changed-only mode.
const feedUrl = new Map();
const urlOf = (slug) => feedUrl.get(slug) || PI(slug);

// Data stamp = when EMA was last actually read (newest fetch in the cache), NOT
// the parse time — a REPARSE run must not make old data look fresh.
const cacheStamp = (dir, ext) => {
  let latest = 0;
  if (existsSync(dir))
    for (const f of readdirSync(dir))
      if (f.endsWith(ext)) latest = Math.max(latest, statSync(join(dir, f)).mtimeMs);
  return latest ? new Date(latest).toISOString().slice(0, 10) : null;
};

const TARGETS = {
  '4.1': 'Therapeutic indications',
  '4.2': 'Posology and method of administration',
  '4.3': 'Contraindications',
  '4.4': 'Special warnings and precautions for use',
  '4.8': 'Undesirable effects',
  '5.1': 'Pharmacodynamic properties',
  '5.2': 'Pharmacokinetic properties',
};
// Per-section length caps. The sections a clinician actually compares (dosing,
// contraindications, warnings, harms, PK) are kept COMPLETE so the comparison is
// fully usable offline — only a high safety cap guards against pathological
// blow-ups. 5.1 is the exception: it is mostly trial-efficacy narrative, so it is
// capped (mechanism of action, its useful part, sits at the top) with the full
// text one tap away via the live SmPC link.
const CAPS = { '4.1': 20000, '4.2': 60000, '4.3': 8000, '4.4': 40000, '4.8': 80000, '5.1': 40000, '5.2': 40000 };
const HEADING = /^[ \t]*(\d\.\d+)[ \t.]+([A-Z][^\n]{3,80})$/gm;
// One Annex I can bundle several SmPCs (one per presentation: an intravenous
// and a subcutaneous form, a tablet and granules, several vaccine doses …).
// Their indications and posology differ, so for these two sections every
// presentation's text is kept, each under the product name from its own
// "1. NAME OF THE MEDICINAL PRODUCT" heading; identical texts appear once.
const NAME_HEADING = /^[ \t]*1\.[ \t]+NAME OF THE MEDICINAL PRODUCT[ \t]*\n+[ \t]*([^\n]{3,160})/gm;
const ALL_PRESENTATIONS = new Set(['4.1', '4.2']);
const norm = (t) => t.toLowerCase().replace(/\s+/g, ' ').trim();

const stripNoise = (raw) =>
  raw
    .replace(//g, '•') // Symbol-font bullet (no glyph in normal fonts) → real bullet
    .replace(/\f/g, '\n')
    .replace(/^[ \t]*\d+\/\d+[ \t]*$/gm, '')
    .replace(/^[ \t]*Page \d+.*$/gim, '')
    .replace(/^[ \t]{2,}\d{1,3}[ \t]*$/gm, '')
    .split('\n').map((l) => l.replace(/[ \t]+$/g, '')).join('\n');

// Re-flow hard-wrapped narrative into paragraphs while preserving table rows
// (2+ column gaps) and bullet lines verbatim, so the app can wrap prose cleanly
// yet keep frequency tables aligned.
export function reflow(text) {
  const isTable = (l) => (l.match(/ {2,}/g) || []).length >= 2;
  const isBullet = (l) => /^\s*[••–\-*]\s+/.test(l);
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push(buf); buf = ''; } };
  for (const raw of text.split('\n')) {
    const l = raw.replace(/\s+$/g, '');
    if (l.trim() === '') { flush(); out.push(''); continue; }
    if (isTable(l)) { flush(); out.push(l); continue; }        // keep table row verbatim
    if (isBullet(l)) { flush(); buf = l.trim(); continue; }    // start paragraph at the bullet
    buf = buf ? `${buf} ${l.trim()}` : l.trim();               // continuation → append
  }
  flush();
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function parseSections(txt) {
  let text = stripNoise(txt);
  const annexII = text.search(/^\s*ANNEX II\b/m);
  if (annexII > 0) text = text.slice(0, annexII);
  const heads = [];
  let m; HEADING.lastIndex = 0;
  while ((m = HEADING.exec(text)) !== null)
    heads.push({ num: m[1], title: m[2].trim(), start: m.index, end: m.index + m[0].length });
  const names = [];
  let n; NAME_HEADING.lastIndex = 0;
  while ((n = NAME_HEADING.exec(text)) !== null) names.push({ name: n[1].trim(), start: n.index });
  const nameAt = (pos) => { let cur = null; for (const x of names) { if (x.start < pos) cur = x.name; else break; } return cur; };
  const sections = {};
  for (const [num, title] of Object.entries(TARGETS)) {
    const hits = heads
      .map((h, i) => ({ h, i }))
      .filter(({ h }) => h.num === num && h.title.toLowerCase().startsWith(title.slice(0, 8).toLowerCase()));
    if (!hits.length) { sections[num] = { title, text: '', missing: true }; continue; }
    const bodies = [];
    for (const { h, i } of ALL_PRESENTATIONS.has(num) ? hits : hits.slice(0, 1)) {
      const e = i + 1 < heads.length ? heads[i + 1].start : text.length;
      const b = reflow(text.slice(h.end, e));
      if (!b || bodies.some((x) => norm(x.text) === norm(b))) continue;
      bodies.push({ text: b, name: nameAt(h.start) });
    }
    let body = bodies.length <= 1
      ? (bodies[0]?.text || '')
      : bodies.map((b) => `▸ ${b.name || 'Further presentation'}\n\n${b.text}`).join('\n\n');
    const cap = CAPS[num];
    if (body.length > cap) body = body.slice(0, cap).replace(/\s+\S*$/, '') + '\n\n[…section truncated — open the full SmPC via the source link above.]';
    sections[num] = { title, text: body, ...(bodies.length > 1 ? { presentations: bodies.length } : {}) };
  }
  return sections;
}

// Returns raw text (from cache or fresh download), or null on failure.
const lastModified = new Map(); // slug -> ISO timestamp of the PDF EMA served (from its Last-Modified header)
const parseLastModified = (headers) => { const m = /^last-modified:\s*(.+)$/im.exec(headers || ''); const d = m ? new Date(m[1].trim()) : null; return d && !isNaN(d) ? d.toISOString() : null; };
// HEAD request: is EMA's copy newer than ours? Returns {ok, lastModified} — no download.
async function headPdf(slug) {
  // One attempt here; a refused check is retried once at the end of the run
  // (see run()) and otherwise just means "not checked this week" (the label is
  // kept). `code` says why: EMA's HTTP status (429 / 403 …), a curl timeout or a
  // connection error — it ends up in smpc-index.json → uncheckedWhy.
  let out = '', curlExit = 0;
  try { out = execFileSync('curl', ['-sIL', '-A', 'Mozilla/5.0', '--max-time', '20', urlOf(slug)], { encoding: 'utf8' }); }
  catch (e) { out = typeof e?.stdout === 'string' ? e.stdout : ''; curlExit = e?.status || 1; }
  const codes = [...out.matchAll(/^HTTP\/\S+\s+(\d{3})/gm)].map((m) => m[1]);
  const code = codes[codes.length - 1] || (curlExit === 28 ? 'timeout' : `curl${curlExit}`);
  if (code === '200') return { ok: true, lastModified: parseLastModified(out), code };
  if (code === '404') return { ok: true, notFound: true, code };
  return { ok: false, code, retryAfter: parseRetryAfter(out) };
}
const ANNEX_LIMIT = 30;         // medicines without a label asked at the Union Register per run (two requests each)
const fetchCode = new Map();    // slug -> why its last download failed (HTTP status / timeout / curl error)
async function rawText(slug, pdfTmp, force = false) {
  const cacheFile = join(CACHE, `${slug}.txt`);
  if (!force && process.env.FORCE !== '1' && existsSync(cacheFile)) return readFileSync(cacheFile, 'utf8');
  for (let attempt = 1; attempt <= 3; attempt++) {
    let code = '000', hdr = '';
    const hdrTmp = pdfTmp + '.hdr';
    try {
      code = execFileSync('curl', ['-sL', '-A', 'Mozilla/5.0', '--max-time', '60', '-D', hdrTmp, '-o', pdfTmp, '-w', '%{http_code}', urlOf(slug)], { encoding: 'utf8' }).trim();
    } catch (e) { code = e?.status === 28 ? 'timeout' : `curl${e?.status ?? ''}`; }
    try { hdr = readFileSync(hdrTmp, 'utf8'); rmSync(hdrTmp); lastModified.set(slug, parseLastModified(hdr)); } catch { /* no headers */ }
    if (code === '200' && existsSync(pdfTmp)) {
      const txtTmp = pdfTmp + '.txt';
      try {
        execFileSync('pdftotext', ['-layout', pdfTmp, txtTmp], { stdio: 'ignore' });
        const t = readFileSync(txtTmp, 'utf8');
        writeFileSync(cacheFile, t);
        rmSync(txtTmp);
        fetchCode.delete(slug); pacer.ok();
        return t;
      } catch { fetchCode.set(slug, 'pdftotext'); return null; }
    }
    if (code === '404') return '404';
    // EMA refused (429 …) or the transfer failed: wait as long as EMA asks
    // (Retry-After), else 20 s, then 40 s (± jitter), and try again.
    fetchCode.set(slug, code);
    if (isBlock(code)) pacer.blocked();
    if (attempt < 3) await sleep(waitMs(parseRetryAfter(hdr), attempt, { base: 20000, cap: 5 * 60000 }));
  }
  return null;
}

// The annex of the Commission's latest decision on this authorisation, for a
// medicine whose EMA PDF belongs to another one. Two requests to the Union
// Register; null when unavailable. The text goes into the cache only once accepted.
function commissionAnnex(m, tmp, after = '') {              // after: only an annex newer than this day
  if (!m.eu) return null;
  const get = (url, out) => execFileSync('curl', ['-fsSL', '-A', 'Mozilla/5.0', '--max-time', '120', '-o', out, url], { stdio: 'ignore' });
  try {
    get(registerPage(m.eu), `${tmp}.htm`);
    const annex = latestAnnex(readFileSync(`${tmp}.htm`, 'utf8'), m.eu);
    if (!annex || annex.date <= after) return null;
    get(annex.url, `${tmp}.anx`);
    execFileSync('pdftotext', ['-layout', `${tmp}.anx`, `${tmp}.anx.txt`], { stdio: 'ignore' });
    return { ...annex, text: readFileSync(`${tmp}.anx.txt`, 'utf8') };
  } catch { return null; } finally {
    for (const x of ['htm', 'anx', 'anx.txt']) rmSync(`${tmp}.${x}`, { force: true });
  }
}

async function run() {
  const limit = process.argv[2] ? parseInt(process.argv[2], 10) : Infinity;
  const reparse = process.env.REPARSE === '1';
  const changedOnly = process.env.CHANGED_ONLY === '1';
  // Wall-clock budget for a changed-only run (minutes): once spent, the
  // remaining labels are kept unchecked and the run finishes normally, so a
  // slow EMA day can never push the job into its hard limit and lose the work.
  const budgetMs = (parseFloat(process.env.TIME_BUDGET_MIN || '0') || Infinity) * 60000;
  const startedAt = Date.now();
  let budgetSpent = false;
  for (const d of [OUT_DIR, CACHE]) mkdirSync(d, { recursive: true });
  const data = JSON.parse(readFileSync(join(root, 'ema-medicines.json'), 'utf8'));

  const only = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null; // debugging: restrict to these slugs (the manifest then lists only them — do not commit it)
  const seen = new Set();
  const drugs = data.authorised.filter((m) => {
    const s = slugOf(m);
    if (!s || seen.has(s) || (only && !only.has(s))) return false;
    seen.add(s); return true;
  });

  // failed = labels this run could not ingest; failedWhy says why per slug:
  // '404' EMA serves no PDF (yet), 'fetch' download failed, 'parse' no QRD
  // section found. drift-report.mjs uses it to tell "EMA is late" from "we are broken".
  const index = { generated: 'dev', source: 'EMA product-information (Annex I, SmPC)', drugs: {}, failed: [], failedWhy: {} };
  const markFailed = (slug, why) => { index.failed.push(slug); index.failedWhy[slug] = why; };
  const twice = reissued(data);                  // medicines whose name an ended authorisation also has
  const evidence = (() => { try { return JSON.parse(readFileSync(join(root, 'label-fingerprints.json'), 'utf8')); } catch { return {}; } })();
  let done = 0, ok = 0, fetched = 0, notfound = 0, fail = 0;
  const CONC = 1; // single-threaded: EMA's burst limit is low, so pace one-at-a-time
  const readDoc = (slug) => { try { return JSON.parse(readFileSync(join(OUT_DIR, `${slug}.json`), 'utf8')); } catch { return null; } };
  const prevIndex = (() => { try { return JSON.parse(readFileSync(INDEX, 'utf8')); } catch { return {}; } })();

  // Changed-only plan per stored label: 'feed' = EMA's list says it changed
  // (download), 'head' = ask EMA's PDF server (rotating cross-check sample, or
  // every label when the list is unavailable / does not name it), 'keep'.
  const plan = new Map();
  const headKind = new Map();                    // slug -> why it gets a HEAD check: 'sample' (rotating cross-check), 'carry' (unchecked last run), 'unlisted' (EMA's list does not name it)
  const feedUpdated = new Map();                 // slug -> EMA list last_updated_date
  let feed = null, headOffset = 0, sampleSize = 0;
  const firstUp = new Set(prevIndex.unchecked || []); // labels a previous run did not reach
  // Why a label was left unchecked last time ('sample' | 'unlisted' | 'feed' …).
  // Only a refused rotating cross-check is carried into the next run as a direct
  // check: a label that was asked directly only because EMA's list was missing
  // (26.11.2026: 1,564 of them) is vouched for by the list once it is back — on
  // 30.11. those 1,534 carried-over checks were sent to EMA anyway and refused.
  const prevWhy = prevIndex.uncheckedWhy || {};
  const originOf = (s) => prevWhy[s]?.origin || prevWhy[s]?.plan || null;
  // No record at all (index from before uncheckedWhy): checked, as before.
  const carryOk = (s) => firstUp.has(s) && (!prevWhy[s] || originOf(s) === 'sample');
  // Without EMA's list, at most this many labels are asked directly per run (in
  // rotation); the rest are recorded unchecked (code 'nolist') without a request.
  const NOLIST_BUDGET = Math.max(0, parseInt(process.env.NOLIST_BUDGET ?? '100', 10) || 0);
  let nolistSkipped = 0;
  if (changedOnly) {
    feed = loadFeed(CACHE, drugs);
    if (feed) for (const m of drugs) { const h = feed.lookup(m); if (h) { feedUpdated.set(slugOf(m), h.updated); if (h.url !== PI(slugOf(m))) feedUrl.set(slugOf(m), h.url); } }
    const stored = drugs.map(slugOf).filter((s) => existsSync(join(OUT_DIR, `${s}.json`))).sort();
    const sampleN = feed ? Math.max(0, parseInt(process.env.HEAD_SAMPLE ?? '100', 10) || 0) : Infinity;
    const changed = new Set(stored.filter((s) => { const u = feedUpdated.get(s); return u && feedNewer(u, readDoc(s)); }));
    // Direct checks carried over from earlier runs come out of this run's
    // sample allowance: while a backlog is waiting the rotation pauses (and
    // resumes where it stopped) instead of adding 100 more every week.
    const carried = stored.filter((s) => carryOk(s) && !changed.has(s) && feedUpdated.get(s)).length;
    const freshN = feed ? Math.max(0, sampleN - carried) : Infinity;
    const start = stored.length ? (prevIndex.headOffset || 0) % stored.length : 0;
    const sample = new Set(freshN >= stored.length ? stored : [...stored, ...stored].slice(start, start + freshN));
    // No list: the direct checks rotate through the corpus NOLIST_BUDGET at a time,
    // labels a previous run did not reach first.
    const nolistPick = feed ? null : new Set([...stored.filter((s) => firstUp.has(s)), ...[...stored, ...stored].slice(start, start + stored.length)].slice(0, NOLIST_BUDGET));
    headOffset = stored.length ? (start + Math.min(feed ? freshN : NOLIST_BUDGET, stored.length)) % stored.length : 0;
    sampleSize = sample.size;
    for (const s of stored) {
      const u = feedUpdated.get(s);
      if (!feed) { plan.set(s, nolistPick.has(s) ? 'head' : 'nolist'); if (nolistPick.has(s)) headKind.set(s, 'unlisted'); continue; }
      plan.set(s, changed.has(s) ? 'feed' : (!u || sample.has(s) || carryOk(s)) ? 'head' : 'keep');
      if (plan.get(s) === 'head') headKind.set(s, !u ? 'unlisted' : carryOk(s) ? 'carry' : 'sample');
    }
    const n = (k) => [...plan.values()].filter((v) => v === k).length;
    console.log(feed
      ? `EMA document list ${feed.timestamp || ''}: ${feed.found}/${drugs.length} medicines found; ${n('feed')} labels changed at EMA, ${n('head')} cross-checked directly (${carried} carried over, ${sampleSize} new from rotation #${start}), ${n('keep')} unchanged`
      : `No EMA document list — checking ${nolistPick.size} of ${stored.length} stored labels directly (NOLIST_BUDGET), the rest wait for the list`);
    if (feed?.stale) console.log('  (last good copy of the list — changes EMA published after its timestamp are picked up next run)');
  }
  // Order of work — EMA's request allowance goes to what matters most first:
  // 0 unchanged per EMA's list (no request at all), 1 labels EMA's list marks
  // as changed, 2 medicines without an extract, 3 direct checks carried over,
  // 4 labels EMA's list does not name, 5 the rotating sample. Within a group,
  // what an earlier run did not reach comes first. (Until 23.11.2026 everything
  // carried over came first — 99 optional checks used up the allowance before
  // the 39 changed labels were tried.)
  const HEAD_RANK = { carry: 3, unlisted: 4, sample: 5 };
  const rank = (m) => { const s = slugOf(m), p = plan.get(s); return p === 'keep' || p === 'nolist' ? 0 : p === 'feed' ? 1 : !p ? 2 : HEAD_RANK[headKind.get(s)] ?? 5; };
  const queue = [...drugs].sort((a, b) => rank(a) - rank(b) || Number(firstUp.has(slugOf(b))) - Number(firstUp.has(slugOf(a))));
  const unchecked = [];                          // stored labels this run could not check
  const uncheckedWhy = {};                       // slug -> { code, plan }: HTTP status / timeout / budget / limit / abort, and the plan it was on
  const noteUnchecked = (slug, code, kind) => {
    if (!unchecked.includes(slug)) unchecked.push(slug);
    const k = kind || plan.get(slug) || 'head';
    // origin = why the label needed a check in the first place (a carried-over
    // check keeps the origin of the run that first missed it).
    uncheckedWhy[slug] = { code: String(code), plan: k, origin: k === 'carry' ? (originOf(slug) || 'sample') : k === 'nolist' ? 'unlisted' : k };
  };
  const forgetUnchecked = (slug) => { const i = unchecked.indexOf(slug); if (i >= 0) unchecked.splice(i, 1); delete uncheckedWhy[slug]; };
  const headRetry = [], retried = new Set();     // HEAD checks EMA refused: retried once after a pause at the end of the run
  const HEAD_RETRY_PAUSE_MS = parseInt(process.env.HEAD_RETRY_PAUSE_MS || '60000', 10);
  let recovered = 0;

  const annexNow = new Set();                    // slugs whose annex was read in this run
  const preset = new Map();                      // slug -> Commission annex to ingest instead of EMA's PDF
  let consecutiveFail = 0, cooldowns = 0, aborted = false;
  const DL_FAIL_LIMIT = 3;                       // downloads failed in a row (3 tries each) before a long pause
  const HEAD_REFUSAL_LIMIT = parseInt(process.env.HEAD_REFUSAL_LIMIT || '6', 10); // refused direct checks in a row before they are suspended for this run
  let headRefusals = 0, headSuspended = false;
  const dlRetried = new Set();                   // changed labels whose download failed once: second try after the other changed labels
  let unchanged = 0, headFailed = 0;
  const refreshed = [];
  const staleCache = [];                         // cached text older than the stored extract and not its source: not re-parsed
  // Keep the extract already on disk listed in the manifest (nothing about it changes).
  const keepExisting = (slug, m) => { if (existsSync(join(OUT_DIR, `${slug}.json`))) { if (!index.drugs[slug]) ok++; index.drugs[slug] = { brand: m.n, inn: m.inn }; return true; } return false; }; // counted once, even when a retried label is kept twice
  // EMA's copy counts as newer when its Last-Modified differs from the one we
  // extracted from — or, for extracts made before that was recorded, when it
  // post-dates the day the text was retrieved.
  const isNewer = (lm, prev) => !!lm && (prev.sourceModified ? lm !== prev.sourceModified : lm.slice(0, 10) > String(prev.retrieved || ''));
  async function worker(id) {
    const pdf = join(CACHE, `.tmp.${id}.pdf`);
    while (queue.length) {
      if (aborted) return;
      const m = queue.shift();
      const slug = slugOf(m);
      done++;
      let cached = existsSync(join(CACHE, `${slug}.txt`));
      let force = false;
      if (changedOnly && !preset.has(slug)) {
        const prev = readDoc(slug);
        if (prev) {
          const step = plan.get(slug) || 'head';
          if (step === 'keep') { unchanged++; keepExisting(slug, m); continue; } // EMA's list: not updated since our extract
          if (step === 'nolist') { nolistSkipped++; keepExisting(slug, m); noteUnchecked(slug, 'nolist', 'nolist'); continue; } // no list, over the direct-check budget: no request
          if (!budgetSpent && Date.now() - startedAt > budgetMs) { budgetSpent = true; console.log(`\n⏱ time budget spent after ${done - 1} labels — the rest is kept unchecked until next week`); }
          if (fetched >= limit || budgetSpent) { keepExisting(slug, m); noteUnchecked(slug, fetched >= limit ? 'limit' : 'budget', step === 'head' ? headKind.get(slug) : step); continue; } // budget spent: not even checked this week
          if (step === 'feed') {
            if (!dlRetried.has(slug)) refreshed.push(`${slug} (${day(prev.emaUpdated || prev.sourceModified || prev.retrieved)} → ${day(feedUpdated.get(slug))}, EMA list)`);
            force = true; cached = false;
          } else {
          // Optional direct check. Once EMA has refused HEAD_REFUSAL_LIMIT of them
          // in a row they are suspended: asking on only uses up the allowance.
          if (headSuspended) { keepExisting(slug, m); noteUnchecked(slug, 'suspended', headKind.get(slug)); continue; }
          const h = await headPdf(slug);
          await sleep(pacer.next());
          if (!h.ok) {                                                       // the label stays as it is
            keepExisting(slug, m); noteUnchecked(slug, h.code, headKind.get(slug));
            if (!retried.has(slug)) { headFailed++; headRetry.push(m); }   // first refusal: one more try at the end of the run
            pacer.blocked();
            if (++headRefusals >= HEAD_REFUSAL_LIMIT) {
              headSuspended = true;
              console.log(`\n⚠ EMA refused ${headRefusals} direct checks in a row (last: ${h.code}) — direct checks suspended for this run; the labels are kept as they are and carried into the next run.`);
              continue;
            }
            const w = waitMs(h.retryAfter, headRefusals, { base: 30000, cap: 10 * 60000 });
            console.log(`⏸ EMA refused a direct check (${slug}: ${h.code}${h.retryAfter != null ? `, Retry-After ${Math.round(h.retryAfter / 1000)} s` : ''}) — waiting ${Math.round(w / 1000)} s (refusal ${headRefusals} of ${HEAD_REFUSAL_LIMIT} in a row)`);
            await sleep(w);
            continue;
          }
          headRefusals = 0; pacer.ok();
          if (retried.has(slug)) recovered++;
          if (h.notFound || !isNewer(h.lastModified, prev)) { unchanged++; keepExisting(slug, m); continue; }
          refreshed.push(`${slug} (${String(prev.sourceModified || prev.retrieved).slice(0, 10)} → ${h.lastModified.slice(0, 10)}, PDF date)`);
          force = true; cached = false;                                        // EMA has a newer PDF: download it
          }
        }
      }
      const given = preset.get(slug);                      // Commission annex (second pass)
      if (!cached && reparse) {                            // a re-parse only touches what is cached — never a fetch failure
        keepExisting(slug, m);                             // keep the file already on disk listed
        continue;
      }
      if (!cached && !given && !reparse && fetched >= limit) { keepExisting(slug, m); continue; } // download budget hit; parse only cached
      if (given) { cached = false; writeFileSync(join(CACHE, `${slug}.txt`), given.text); }
      let t = given ? given.text : reparse && !cached ? null : await rawText(slug, pdf, force);
      if (!cached && !given && t && t !== '404') { fetched++; consecutiveFail = 0; }
      if (!t) { // genuine fetch failure (not 404), after 3 tries
        consecutiveFail++;
        const code = fetchCode.get(slug) || '?';
        if (consecutiveFail >= DL_FAIL_LIMIT) { // several labels in a row: EMA is blocking — pause 5, 10, 20, 20, 20 min (± jitter), then this label again
          if (++cooldowns > 5) { aborted = true; queue.unshift(m); console.log(`\n⚠ EMA still blocking after ${cooldowns - 1} pauses (last: ${code}) — stopping. Re-run later to resume (cache persists, ${ok} done).`); return; }
          const w = waitMs(null, cooldowns, { base: 5 * 60000, cap: 20 * 60000 });
          console.log(`\n⏸ ${consecutiveFail} downloads failed in a row (last: ${slug}, ${code}) — EMA rate limit active. Pausing ${Math.round(w / 60000)} min (pause ${cooldowns}/5)…`);
          await sleep(w);
          consecutiveFail = 0;
          queue.unshift(m); // retry this drug after the pause
          continue;
        }
        // A label EMA marked as changed is not given up after one failed
        // download: it goes back in line behind the other changed and missing
        // labels — ahead of every optional direct check.
        if (changedOnly && plan.get(slug) === 'feed' && !dlRetried.has(slug)) {
          dlRetried.add(slug);
          const at = queue.findIndex((x) => rank(x) > 2);
          queue.splice(at < 0 ? queue.length : at, 0, m);
          console.log(`↻ ${slug}: download failed (${code}) — second try after the other changed labels`);
          continue;
        }
        console.log(`✗ ${slug}: download failed (${code})${existsSync(join(OUT_DIR, `${slug}.json`)) ? ' — old extract kept' : ''}`);
      }
      if (!t || t === '404') { if (t === '404') notfound++; else fail++; markFailed(slug, t === '404' ? '404' : 'fetch'); keepExisting(slug, m); if (!cached) await sleep(200); continue; }
      const prev = readDoc(slug);
      // A cached text is this medicine's source only while it is the text the stored
      // extract was parsed from. The weekly CI refresh replaces extracts without
      // touching this machine's cache (9.11.2026: 643 of 1,563 were newer than their
      // cached text) — re-parsing an older cached text would put a superseded label
      // back. Such a label is kept as it is; FORCE=1 downloads it again.
      if (cached && process.env.FORCE !== '1') {
        const cachedDay = (() => { try { return new Date(statSync(join(CACHE, `${slug}.txt`)).mtimeMs).toISOString().slice(0, 10); } catch { return ''; } })();
        if (prev?.sourceSha && prev.retrieved && cachedDay < prev.retrieved && createHash('sha256').update(t).digest('hex') !== prev.sourceSha) { staleCache.push(slug); keepExisting(slug, m); continue; }
      }
      const sha256 = (x) => createHash('sha256').update(x).digest('hex');
      // A cached annex keeps saying so when it is parsed again.
      let annex = given || (cached && prev?.annexDate && prev.sourceSha === sha256(t) ? { url: prev.url, date: prev.annexDate, decision: prev.decision } : null);
      const emaDates = { ...(lastModified.get(slug) || prev?.sourceModified ? { sourceModified: lastModified.get(slug) || prev.sourceModified } : {}), // EMA's Last-Modified of the PDF (weekly change check)
        ...((!cached && feedUpdated.get(slug)) || prev?.emaUpdated ? { emaUpdated: (!cached && feedUpdated.get(slug)) || prev.emaUpdated } : {}) }; // EMA document list's last_updated_date of the PDF this text came from
      const verdict = judge(m, annex ? {} : emaDates, euNumbers(t), twice.has(m.num), t);
      if (BAD.has(verdict.state)) {
        const led = evidence.registration?.[slug];
        const prevSha = prev && (prev.sourceSha || (evidence.smpc?.[slug]?.retrieved === prev.retrieved ? evidence.smpc[slug].sha : null));
        const storedBad = !!prev && BAD.has(judge(m, prev, prev.euNumbers || (led && led.sha === prevSha ? led.eu : null), twice.has(m.num)).state);
        const before = prevIndex.rejected?.[slug];
        index.rejected = { ...(index.rejected || {}), [slug]: { state: verdict.state, why: verdict.why, url: urlOf(slug), since: before?.since || new Date().toISOString().slice(0, 10), ...(storedBad || before?.storedWithdrawn ? { storedWithdrawn: true } : {}) } };
        console.log(`✗ ${slug}: EMA's PDF refused (${verdict.state}: ${verdict.why})${prev && !storedBad ? ' — stored label kept' : ''}`);
        fail++; markFailed(slug, verdict.state);
        rmSync(join(CACHE, `${slug}.txt`), { force: true });                // a later run must not ingest it from the cache
        if (storedBad) rmSync(join(OUT_DIR, `${slug}.json`)); else { noteRefused(slug, verdict.state); keepExisting(slug, m); }
        if (!cached) await sleep(pacer.next(2));
        continue;                                                            // without a stored label: Commission annex, below
      }
      let sections = parseSections(t);
      // Scrambled passages (scrambled.mjs): the Commission annex when it is readable
      // and complete, else the affected sections are withheld.
      let unreadable = scrambledSections(sections), emaRefused = index.rejected?.[slug] ? feedUpdated.get(slug) : null, refusedWhy = index.rejected?.[slug]?.state;
      const garbled = unreadable.length > 0;
      if (unreadable.length) {
        const alt = annex || reparse ? null : commissionAnnex(m, pdf);
        const other = alt && judge(m, {}, euNumbers(alt.text), twice.has(m.num), alt.text).state === 'match' ? parseSections(alt.text) : null;
        const usable = other && !scrambledSections(other).length && Object.keys(sections).every((k) => sections[k].missing || hasSec(other, k));
        console.log(`⚠ ${slug}: scrambled text in ${unreadable.join('/')} — ${usable ? `Commission annex of ${alt.date} used instead` : 'section(s) withheld'}`);
        if (usable) {
          // An older annex can lack changes EMA has made since: say so, and compare what can be read in both.
          if (feedUpdated.get(slug) && day(feedUpdated.get(slug)) > alt.date) {
            const flat = (s) => String(s?.text || '').replace(/\s+/g, ' ').trim();
            const readable = Object.keys(sections).filter((k) => !unreadable.includes(k) && !sections[k].missing), differ = readable.filter((k) => flat(sections[k]) !== flat(other[k]));
            olderAnnex.push(`${slug}: annex of ${alt.date} is older than EMA's unreadable edition of ${day(feedUpdated.get(slug))}; sections readable in both: ${differ.length ? `${differ.join('/')} DIFFER` : `${readable.join('/') || 'none'} identical`}; ${unreadable.join('/')} not comparable`);
          }
          t = alt.text; annex = alt; sections = other; unreadable = [];
          emaRefused = feedUpdated.get(slug); refusedWhy = 'scrambled';
          annexNow.add(slug);
          writeFileSync(join(CACHE, `${slug}.txt`), t);
        } else sections = withhold(sections, unreadable);
      }
      sections = cleanSections(sections);                    // stray control characters
      if (!Object.values(sections).some((s) => !s.missing && s.text)) { fail++; markFailed(slug, 'parse'); keepExisting(slug, m); continue; }
      const doc = {
        slug, brand: m.n, inn: m.inn, holder: m.holder, url: annex ? annex.url : urlOf(slug), source: annex ? 'European Commission decision annex (Annex I, SmPC)' : 'EMA product-information (Annex I, SmPC)',
        retrieved: (() => { try { return new Date(statSync(join(CACHE, `${slug}.txt`)).mtimeMs).toISOString().slice(0, 10); } catch { return null; } })(), // when the PDF text was fetched from EMA
        sourceSha: createHash('sha256').update(t).digest('hex'), // fingerprint of the raw PDF text this extract was parsed from (validate-release.py: same source + different sections = parser drift)
        ...(annex ? { annexDate: annex.date, ...(annex.decision ? { decision: annex.decision } : {}), ...(emaRefused ? { emaRefused, emaRefusedWhy: refusedWhy } : prev?.emaRefused ? { emaRefused: prev.emaRefused, emaRefusedWhy: prev.emaRefusedWhy } : {}) } : emaDates),
        euNumbers: euNumbers(t), // section 8: the authorisation this document belongs to (gate G9)
        sections,
      };
      const why = regressed(slug, doc);
      if (why) { guarded.push(`${slug} (${why})`); if (garbled && !annex) noteRefused(slug, 'scrambled'); }               // keep the good file already on disk
      else writeFileSync(join(OUT_DIR, `${slug}.json`), JSON.stringify(doc));
      index.drugs[slug] = { brand: m.n, inn: m.inn };
      ok++;
      if (done % 25 === 0) process.stdout.write(`  …${done}/${drugs.length}  ok:${ok} fetched:${fetched} 404:${notfound} fail:${fail}\n`);
      if (!cached) await sleep(pacer.next(2)); // ~1 request / 2 s to stay under EMA's burst limit, slower after a refusal
    }
    if (existsSync(pdf)) rmSync(pdf);
  }

  // Write-time guard: a re-parse must never silently degrade a label that was
  // already good. If the file on disk has a required section the new parse
  // lost, or the new text is under 40% of the old, the old file is kept and the
  // slug is reported (index.guarded) for a manual look.
  const REQUIRED = ['4.1', '4.2', '4.3', '4.4', '4.8'];
  const hasSec = (secs, k) => !!(secs?.[k] && !secs[k].missing && String(secs[k].text || '').trim());
  const secLen = (secs) => Object.values(secs || {}).reduce((n, x) => n + (x && !x.missing && x.text ? x.text.length : 0), 0);
  const guarded = [], olderAnnex = [];
  // The stored label stays although EMA lists a later PDF: which one was refused, and why.
  // Otherwise the label would count as "behind" and be fetched again every week.
  const noteRefused = (slug, state) => {
    const d = readDoc(slug), at = feedUpdated.get(slug);
    if (!d || !at) return;
    const { sections, emaRefused: _, emaRefusedWhy: __, ...head } = d;
    writeFileSync(join(OUT_DIR, `${slug}.json`), JSON.stringify({ ...head, emaRefused: at, emaRefusedWhy: state, sections }));
  };
  const regressed = (slug, next) => {
    const file = join(OUT_DIR, `${slug}.json`);
    if (!existsSync(file)) return null;
    let prev; try { prev = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    const scrambled = scrambledSections(prev.sections);                      // never worth keeping
    if (scrambled.length) prev = { ...prev, sections: withhold(prev.sections, scrambled) };
    const lost = REQUIRED.filter((k) => hasSec(prev.sections, k) && !hasSec(next.sections, k));
    if (lost.length) return `lost ${lost.join('/')}`;
    const pl = secLen(prev.sections), nl = secLen(next.sections);
    if (pl >= 2000 && nl < 0.4 * pl) return `text ${pl}→${nl} chars`;
    return null;
  };

  console.log(`SmPC batch: ${drugs.length} unique authorised medicines (downloadLimit=${limit}, reparse=${reparse})`);
  await Promise.all(Array.from({ length: CONC }, (_, i) => worker(i)));

  // HEAD checks EMA refused (429 / 403 / timeouts) get one more try after a
  // pause: most refusals are a burst limit, and on 5., 12. and 19.10.2026 such
  // refusals alone turned the weekly run red. Not when EMA blocked the run
  // outright or the time budget is gone.
  if (changedOnly && headRetry.length && !aborted && !budgetSpent && !headSuspended) {
    console.log(`\n↻ retrying ${headRetry.length} refused HEAD check(s) once after ${Math.round(HEAD_RETRY_PAUSE_MS / 1000)} s…`);
    await sleep(HEAD_RETRY_PAUSE_MS);
    for (const m of headRetry) { const s = slugOf(m); retried.add(s); forgetUnchecked(s); queue.push(m); }
    consecutiveFail = 0; headRefusals = 0;
    await worker(0);
    console.log(`  retry: ${recovered} of ${headRetry.length} recovered`);
  }

  // A run that stopped early (EMA blocking) leaves part of the queue untouched:
  // those labels stay listed exactly as they are and are checked first next run.
  for (const m of queue) {
    const slug = slugOf(m);
    if (keepExisting(slug, m) && changedOnly && plan.get(slug) !== 'keep') noteUnchecked(slug, plan.get(slug) === 'nolist' ? 'nolist' : 'abort', plan.get(slug) === 'head' ? headKind.get(slug) : plan.get(slug));
  }
  queue.length = 0;

  // An authorised medicine that still has no label — EMA's PDF refused, not
  // published yet, blocked, or not reached — gets the annex of the Commission's
  // decision when its section 8 names the medicine's own number. Asked every run,
  // whatever EMA's list says; the Union Register is another server than EMA's.
  if (!reparse) {
    const withheld = (m) => Object.values(readDoc(slugOf(m))?.sections || {}).some((s) => s.withheld);
    const missing = drugs.filter((m) => m.eu && (!existsSync(join(OUT_DIR, `${slugOf(m)}.json`)) || withheld(m)));
    // … and where EMA's latest PDF was refused, a later decision's annex replaces the stored label.
    const refused = drugs.filter((m) => m.eu && !missing.includes(m) && readDoc(slugOf(m))?.emaRefused && !(index.drugs[slugOf(m)] && annexNow.has(slugOf(m))));
    for (const m of [...missing, ...refused].slice(0, ANNEX_LIMIT)) {
      const slug = slugOf(m), d = readDoc(slug), alt = commissionAnnex(m, join(CACHE, '.tmp.annex'), refused.includes(m) ? d.annexDate || day(d.emaUpdated || d.sourceModified || d.retrieved) : '');
      await sleep(1000);
      if (!alt && refused.includes(m)) continue;                              // nothing newer
      if (!alt || judge(m, {}, euNumbers(alt.text), twice.has(m.num), alt.text).state !== 'match') { console.log(`  ${slug}: no label at EMA, no matching Commission annex either`); continue; }
      if (scrambledSections(parseSections(alt.text)).length && readDoc(slug)) { console.log(`  ${slug}: sections stay withheld, the Commission annex is scrambled too`); continue; }
      preset.set(slug, alt); queue.push(m);
      if (index.failed.includes(slug)) { index.failed = index.failed.filter((x) => x !== slug); delete index.failedWhy[slug]; }
      const before = index.rejected?.[slug] || prevIndex.rejected?.[slug];
      if (before) index.rejected = { ...(index.rejected || {}), [slug]: { ...before, usedInstead: alt.url } };
      console.log(`✓ ${slug}: Commission annex of ${alt.date} used`);
    }
    const stopped = aborted; aborted = false;
    if (queue.length) await worker(0);
    aborted = stopped;
  }
  // Still without a label: keep saying why it was withdrawn.
  for (const [slug, r] of Object.entries(prevIndex.rejected || {}))
    if (!index.rejected?.[slug] && drugs.some((m) => slugOf(m) === slug) && !existsSync(join(OUT_DIR, `${slug}.json`))) index.rejected = { ...(index.rejected || {}), [slug]: r };

  if (changedOnly) {
    const u = [...new Set(unchecked)];
    if (u.length) { index.unchecked = u; index.uncheckedWhy = Object.fromEntries(u.map((s) => [s, uncheckedWhy[s] || { code: '?', plan: plan.get(s) || 'head' }])); }
    const repeat = u.filter((s) => firstUp.has(s));                          // unchecked two runs in a row
    if (repeat.length) index.uncheckedRepeat = repeat;
    // Stored labels EMA marked as changed whose download failed: the old extract
    // is kept (they are "behind" in the drift report) — named, not hidden in `failed`.
    const downloadFailed = index.failed.filter((s) => index.failedWhy[s] === 'fetch' && existsSync(join(OUT_DIR, `${s}.json`)));
    if (downloadFailed.length) index.downloadFailed = downloadFailed;
    if (aborted || budgetSpent || headSuspended || nolistSkipped || u.length) {
      const kind = (k) => u.filter((s) => (uncheckedWhy[s]?.plan || '') === k).length;
      const codes = {}; for (const s of u) { const c = uncheckedWhy[s]?.code || '?'; codes[c] = (codes[c] || 0) + 1; }
      index.incomplete = {
        reason: aborted ? 'EMA kept blocking requests' : nolistSkipped ? `no EMA document list, direct checks limited to ${NOLIST_BUDGET}` : budgetSpent ? 'time budget spent' : fetched >= limit ? 'download limit reached' : headSuspended ? 'EMA kept blocking direct checks, cross-check suspended' : 'some checks failed',
        unchecked: u.length,
        changed: kind('feed'),                 // EMA's list says these changed and they were NOT fetched — a real gap
        sample: kind('sample'), sampleSize,    // rotating cross-check HEADs refused — EMA's list says these are unchanged
        carry: kind('carry'), unlisted: kind('unlisted'), nolist: kind('nolist'),
        repeat: repeat.length, codes,
      };
    }
    index.headOffset = headOffset;
    if (feed?.stale) index.emaListStale = true;
    if (feed?.timestamp) index.emaList = feed.timestamp;
  }

  // Extracts of medicines that are no longer authorised (withdrawn, revoked,
  // renamed to a new EPAR slug) must not stay in the corpus — the app would
  // still offer them as a current label. ema-medicines.json passed the daily
  // release gates; the plausibility floor guards against a truncated list.
  const removed = [];
  if (!only && drugs.length >= 1000) {
    const current = new Set(drugs.map(slugOf));
    const extra = readdirSync(OUT_DIR).filter((f) => f.endsWith('.json') && !current.has(f.slice(0, -5)));
    if (extra.length <= 50) for (const f of extra) { unlinkSync(join(OUT_DIR, f)); removed.push(f.slice(0, -5)); }
    else console.log(`⚠ ${extra.length} extracts without an authorised medicine — too many to be real, nothing removed`);
  }

  index.count = Object.keys(index.drugs).length;
  // a changed-only run DID read EMA today (every HEAD check), so the stamp is today
  index.generated = process.env.STAMP || (changedOnly ? new Date().toISOString().slice(0, 10) : cacheStamp(CACHE, '.txt')) || index.generated;
  if (guarded.length) index.guarded = guarded; else delete index.guarded;
  writeFileSync(INDEX, JSON.stringify(index));
  console.log(`\nDONE. parsed:${ok} newDownloads:${fetched} 404:${notfound} failed:${fail} guarded(kept previous file):${guarded.length} removed(no longer authorised):${removed.length}${removed.length ? ` [${removed.join(', ')}]` : ''}`);
  if (index.incomplete) { const i = index.incomplete; console.log(`  ⚠ INCOMPLETE (${i.reason}): ${i.unchecked} labels not checked — changed at EMA: ${i.changed}, cross-check sample: ${i.sample} of ${i.sampleSize}, carried over: ${i.carry}, unlisted: ${i.unlisted}, repeat: ${i.repeat}; codes: ${Object.entries(i.codes).map(([c, n]) => `${c}×${n}`).join(' ') || '—'} — carried into the next run (changed labels first)`); }
  if (index.rejected) console.log(`  ⚠ EMA's PDF refused (not this authorisation's document): ${Object.entries(index.rejected).map(([s, r]) => `${s} (${r.state}${r.usedInstead ? ', Commission annex used' : ''})`).join(', ')}`);
  if (index.downloadFailed) console.log(`  ⚠ download failed, old extract kept: ${index.downloadFailed.join(', ')}`);
  if (changedOnly) {
    console.log(`  changed-only: unchanged:${unchanged} refreshed:${refreshed.length} headFailed:${headFailed} (recovered on retry: ${recovered}) minutes:${Math.round((Date.now() - startedAt) / 60000)}${budgetSpent ? ' (time budget spent)' : ''}`);
    if (refreshed.length) console.log(`  refreshed: ${refreshed.join('; ')}`);
  }
  for (const x of olderAnnex) console.log(`::warning::EU label ${x}`);
  if (guarded.length) console.log(`  guarded: ${guarded.join('; ')}`);
  if (staleCache.length) console.log(`  kept, NOT re-parsed: ${staleCache.length} label(s) whose cached text is older than the stored extract (refreshed elsewhere since) — FORCE=1 downloads them again`);
  console.log(`Manifest: ${index.count} drugs → smpc-index.json ; per-drug JSON → smpc-data/`);
}
// Run only as a script — the test suite imports parseSections() without side effects.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) run();
