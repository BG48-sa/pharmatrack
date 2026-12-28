// Whose label is it? — scripts/smpc/registration.mjs and the refusal of another
// authorisation's PDF in extract-all.mjs (Aumseqa, 28.12.2026: revoked as
// EU/1/25/2006, authorised again as EU/1/26/2093, EMA still serving the old PDF).
// No network: a fake `curl` / `pdftotext` first on PATH serve small texts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { euNumbers, judge, latestAnnex, reissued, WATERMARK_MIN, watermarkRun } from '../../scripts/smpc/registration.mjs';
import { scrambledSections, cleanSections } from '../../scripts/smpc/scrambled.mjs';
import { feedNewer } from '../../scripts/smpc/ema-feed.mjs';
import { deadRegistrations, ledgerText } from '../../scripts/label-fingerprints.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const EXTRACT = join(here, '..', 'smpc', 'extract-all.mjs');
const { cases } = JSON.parse(readFileSync(join(here, 'fixtures', 'smpc', 'registration-cases.json'), 'utf8'));
const EMA = 'https://www.ema.europa.eu/en/documents/product-information/aumseqa-epar-product-information_en.pdf';
const REG = 'https://ec.europa.eu/health/documents/community-register';
const ANNEX = `${REG}/2026/20261221171731/anx_171731_en.pdf`;

for (const c of cases) test(`judge: ${c.name}`, () => assert.equal(judge(c.med, c.doc, c.numbers, c.reissued, c.text).state, c.state));

const pdf = (number, stamp = '') => `ANNEX I
1.    NAME OF THE MEDICINAL PRODUCT

Aumseqa 55 mg film-coated tablets

4.1    Therapeutic indications

Aumseqa as monotherapy is indicated for:
•    the first-line treatment of adult patients.
${stamp}
4.2    Posology and method of administration

The recommended dose is 110 mg (see EU/1/99/999/001 for another product).

4.3    Contraindications

Hypersensitivity to the active substance.

8.    MARKETING AUTHORISATION NUMBER(S)

${number}

9.    DATE OF FIRST AUTHORISATION/RENEWAL OF THE AUTHORISATION

ANNEX II
`;
const STAMP = 'd ise or th au er ng lo o tn uc od pr al n ici ed M'.split(' ').join('\n\n');

test('euNumbers: section 8 only, every presentation, odd spacing', () => {
  assert.deepEqual(euNumbers(pdf('EU/1/26/2093/001\nEU/1/26/2093/002')), ['EU/1/26/2093']);
  assert.deepEqual(euNumbers(pdf('EU/1/04/0299/001') + pdf('EU / 1 / 13 / 829 / 001')), ['EU/1/04/299'], 'nothing after Annex II');
  assert.deepEqual(euNumbers('16. MARKETING AUTHORISATION NUMBER(S)\nEU/1/13/829/001'), ['EU/1/13/829'], 'falls back to the whole text');
  assert.deepEqual(euNumbers(pdf('EU/0/00/000/000').replace('EU/1/99/999/001', '')), []);
  assert.ok(watermarkRun(pdf('', STAMP)) >= WATERMARK_MIN);
});

const page = (rows, { eu = 'EU/1/26/2093', status = 'ACTIVE' } = {}) => `<script>
{"type":"name","title":"Product name","value":"Aumseqa","meta":{"pre":"h","id":"2093","status_name":"${status}"}},
{"type":"eu_num","title":"EU number","value":"${eu}","meta":{}}];
		var dataSet_proc = [
${rows.map((r) => JSON.stringify(r)).join(',\n')}];
</script>`;
const proc = (id, date, anx = true) => ({ id, type: 'x', decision: { number: date ? '(2026) 9709' : null, date }, files_anx: anx ? [{ code: 'de' }, { code: 'en' }] : null });

test('latestAnnex: newest decision that has an English annex, active product with that number only', () => {
  const rows = [proc('171731', '2026-12-21'), proc('160000', '2026-02-12'), proc('172000', null), proc('172500', '2026-12-27', false)];
  assert.deepEqual(latestAnnex(page(rows), 'EU/1/26/2093'), { url: ANNEX, date: '2026-12-21', decision: 'C(2026) 9709' });
  assert.equal(latestAnnex(page(rows, { status: 'REVOKED' }), 'EU/1/26/2093'), null);
  assert.equal(latestAnnex(page(rows, { eu: 'EU/1/25/2006' }), 'EU/1/26/2093'), null);
  assert.equal(latestAnnex(page([]), 'EU/1/26/2093'), null);
  assert.equal(latestAnnex('Server temporarily unavailable', 'EU/1/26/2093'), null);
});

test('reissued: same name, other product number, and it really had been authorised', () => {
  const a = { n: 'Aumseqa', num: 'B' };
  assert.deepEqual([...reissued({ authorised: [a], gone: [{ n: 'Aumseqa', num: 'A', d: '2026-02-12' }] })], ['B']);
  assert.deepEqual([...reissued({ authorised: [a], gone: [{ n: 'Aumseqa', num: 'A' }] })], [], 'a refused application had no label');
});

test('ledger: registration entries live and die with the text they were read from', () => {
  const ledger = { smpc: {}, uspi: {}, registration: { a: { eu: ['EU/1/1'], sha: 'x' }, b: { eu: [], sha: 'x' }, c: { eu: [], sha: 'x' }, gone: { eu: [], sha: 'x' } } };
  const docs = new Map([['a', { sourceSha: 'x' }], ['b', { sourceSha: 'y' }], ['c', { sourceSha: 'x', euNumbers: ['EU/1/1'] }]]);
  assert.deepEqual(deadRegistrations(docs, ledger), ['b', 'c', 'gone']);
  assert.deepEqual(JSON.parse(ledgerText(ledger)).registration.a, { eu: ['EU/1/1'], sha: 'x' });
});

// ── the extractor, end to end ────────────────────────────────────────────────
const CURL = `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2); const url = a[a.length - 1];
const flag = (f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : null; };
const web = JSON.parse(fs.readFileSync(process.env.FAKE_WEB, 'utf8')); const hit = web[url];
if (hit === 429) { if (flag('-w')) process.stdout.write('429'); else if (a.includes('-sIL')) process.stdout.write('HTTP/2 429\\r\\n\\r\\n'); process.exit(0); }
if (hit === undefined && a.includes('-fsSL')) process.exit(22);
if (flag('-D')) fs.writeFileSync(flag('-D'), 'HTTP/2 200\\r\\nlast-modified: Thu, 08 Oct 2026 09:17:17 GMT\\r\\n\\r\\n');
if (flag('-o')) fs.writeFileSync(flag('-o'), hit || '');
if (flag('-w')) process.stdout.write(hit === undefined ? '404' : '200');
`;
function run(web, stored, { env: extra = {}, index: prevIndex, list } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eu-registration-')), bin = join(root, 'bin');
  for (const d of ['bin', 'smpc-data', '.smpc-cache']) mkdirSync(join(root, d));
  writeFileSync(join(bin, 'curl'), CURL); chmodSync(join(bin, 'curl'), 0o755);
  writeFileSync(join(bin, 'pdftotext'), '#!/bin/sh\ncp "$2" "$3"\n'); chmodSync(join(bin, 'pdftotext'), 0o755);
  writeFileSync(join(root, 'web.json'), JSON.stringify(web));
  writeFileSync(join(root, 'ema-medicines.json'), JSON.stringify({
    authorised: [{ n: 'Aumseqa', inn: 'aumolertinib', num: 'EMEA/H/C/007167', eu: 'EU/1/26/2093', d: '2026-12-21', url: 'https://www.ema.europa.eu/en/medicines/human/EPAR/aumseqa' }],
    gone: [{ n: 'Aumseqa', num: 'EMEA/H/C/006069', d: '2026-02-12' }],
  }));
  const file = join(root, 'smpc-data', 'aumseqa.json');
  if (stored) writeFileSync(file, JSON.stringify(stored));
  if (list) writeFileSync(join(root, '.smpc-cache', 'epar-documents.json'), JSON.stringify(list));
  if (prevIndex) writeFileSync(join(root, 'smpc-index.json'), JSON.stringify(prevIndex));
  try {
    const env = { ...process.env, SMPC_ROOT: root, SLEEP_SCALE: '0', FAKE_WEB: join(root, 'web.json'), PATH: `${bin}:${process.env.PATH}` };
    for (const k of ['CHANGED_ONLY', 'FORCE', 'REPARSE', 'ONLY', 'STAMP']) delete env[k];
    Object.assign(env, extra);
    const r = spawnSync(process.execPath, [EXTRACT], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    let drift = null;
    if (list) { const d = spawnSync(process.execPath, [DRIFT, '--json', join(root, 'drift.json'), '--max-days', '99999'], { env, encoding: 'utf8' }); assert.equal(d.status, 0, d.stderr); drift = JSON.parse(readFileSync(join(root, 'drift.json'), 'utf8')); }
    return { log: r.stdout, drift, doc: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null, index: JSON.parse(readFileSync(join(root, 'smpc-index.json'), 'utf8')) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const REGISTER = { [`${REG}/html/h2093.htm`]: page([proc('171731', '2026-12-21')]) };
const old = (extra) => ({ slug: 'aumseqa', url: EMA, retrieved: '2026-12-24', sourceSha: 'f'.repeat(64), sections: { '4.1': { text: 'Stored text.' } }, ...extra });

test('extraction: the right PDF is ingested and carries its number', () => {
  const { doc, index } = run({ [EMA]: pdf('EU/1/26/2093/001') });
  assert.deepEqual([doc.euNumbers, doc.url, index.rejected], [['EU/1/26/2093'], EMA, undefined]);
});

test("extraction: another authorisation's PDF is refused, the Commission annex used, dates of the refused PDF dropped", () => {
  const { doc, index } = run({ [EMA]: pdf('EU/1/25/2006/001', STAMP), ...REGISTER, [ANNEX]: pdf('EU/1/26/2093/001') }, old({ sourceModified: '2026-10-08T09:17:17.000Z', emaUpdated: '2026-10-05T13:04:00Z' }));
  assert.equal(doc.url, ANNEX);
  assert.deepEqual([doc.euNumbers, doc.annexDate, doc.sourceModified, doc.emaUpdated], [['EU/1/26/2093'], '2026-12-21', undefined, undefined]);
  assert.equal(doc.sections['4.1'].text, 'Aumseqa as monotherapy is indicated for:\n•    the first-line treatment of adult patients.');
  assert.deepEqual([index.rejected.aumseqa.usedInstead, index.rejected.aumseqa.storedWithdrawn], [ANNEX, true]);
  assert.deepEqual(index.failed, []);
});

test('extraction: no usable annex → no label, reason recorded; a wrong stored label goes, a right one stays', () => {
  const wrong = { [EMA]: pdf('EU/1/25/2006/001') };
  for (const web of [wrong, { ...wrong, ...REGISTER, [ANNEX]: pdf('EU/1/25/2006/001') }]) {
    const { doc, index } = run(web, old({ sourceModified: '2026-10-08T09:17:17.000Z' }));
    assert.equal(doc, null);
    assert.deepEqual([index.count, index.failedWhy.aumseqa], [0, 'mismatch']);
    assert.match(index.rejected.aumseqa.why, /EU\/1\/25\/2006/);
  }
  const kept = run(wrong, old({ euNumbers: ['EU/1/26/2093'] }));
  assert.equal(kept.doc.sections['4.1'].text, 'Stored text.');
  assert.equal(kept.index.count, 1);
});

test('weekly run: a withdrawn or missing label gets the Commission annex even while EMA blocks or has nothing', () => {
  const index = { generated: '2026-12-28', drugs: {}, rejected: { aumseqa: { state: 'watermark', why: 'stamped', url: EMA, since: '2026-12-28', storedWithdrawn: true } } };
  const opts = { env: { CHANGED_ONLY: '1', HEAD_RETRY_PAUSE_MS: '0' }, index };
  for (const ema of [{ [EMA]: 429 }, {}]) {
    const { doc, index: after } = run({ ...ema, ...REGISTER, [ANNEX]: pdf('EU/1/26/2093/001') }, null, opts);
    assert.deepEqual([doc?.url, doc?.euNumbers], [ANNEX, ['EU/1/26/2093']]);
    assert.deepEqual([after.count, after.failed, after.rejected.aumseqa.usedInstead], [1, [], ANNEX]);
    const none = run(ema, null, opts);                                   // register has nothing either: the reason stays on record
    assert.deepEqual([none.doc, none.index.rejected.aumseqa], [null, index.rejected.aumseqa]);
  }
});

test('an annex gives way to what EMA publishes after the decision, not to the refused edition', () => {
  const annex = { annexDate: '2026-12-21', retrieved: '2026-12-28', emaRefused: '2026-12-22T08:00:00Z' };
  assert.deepEqual(['2026-10-05T13:04:00Z', '2026-12-22T08:00:00Z', '2026-12-23T08:00:00Z'].map((d) => feedNewer(d, annex)), [false, false, true]);
});

// ── scrambled passages (scrambled.mjs) ───────────────────────────────────────
for (const c of JSON.parse(readFileSync(join(here, 'fixtures', 'smpc', 'scrambled-cases.json'), 'utf8')).cases)
  test(`scrambled: ${c.name}`, () => {
    assert.deepEqual(scrambledSections(c.sections), c.scrambled);
    if (c.clean) assert.equal(cleanSections(c.sections)['4.2'].text, c.clean);
  });

const garble = (t) => t.replace('The recommended dose is 110 mg', 'The recommended GRVH\x03LV\x03\x14\x14\x13\x03PJ');
const own = pdf('EU/1/26/2093/001');

test('extraction: scrambled text → the readable Commission annex; else the section is withheld, never shown', () => {
  const good = run({ [EMA]: garble(own), ...REGISTER, [ANNEX]: own }, old());
  assert.equal(good.doc.url, ANNEX);
  assert.match(good.doc.sections['4.2'].text, /110 mg/);
  for (const annex of [{}, { ...REGISTER, [ANNEX]: garble(own) }, { ...REGISTER, [ANNEX]: pdf('EU/1/25/2006/001') }]) {
    const { doc } = run({ [EMA]: garble(own), ...annex }, old());
    assert.deepEqual([doc.url, doc.sections['4.2'].text, doc.sections['4.2'].missing], [EMA, '', true]);
    assert.match(doc.sections['4.2'].withheld, /unreadable/);
    assert.match(doc.sections['4.1'].text, /monotherapy/);
  }
});

test('extraction: a stored readable label is not given up for a scrambled edition, a stored scrambled one is', () => {
  const stored = (text) => old({ euNumbers: ['EU/1/26/2093'], sections: { '4.1': { text: 'Stored.' }, '4.2': { text } } });
  const kept = run({ [EMA]: garble(own) }, stored('Readable dose.'));
  assert.equal(kept.doc.sections['4.2'].text, 'Readable dose.');
  assert.match(kept.index.guarded[0], /lost 4\.2/);
  assert.equal(run({ [EMA]: garble(own) }, stored('GRVH\x03LV')).doc.sections['4.2'].withheld !== undefined, true);
});

test('weekly run: a withheld section is filled once a readable annex exists', () => {
  const withheld = old({ euNumbers: ['EU/1/26/2093'], sections: { '4.1': { text: 'Stored.' }, '4.2': { text: '', missing: true, withheld: 'x' } } });
  const { doc } = run({ [EMA]: 429, ...REGISTER, [ANNEX]: own }, withheld, { env: { CHANGED_ONLY: '1', HEAD_RETRY_PAUSE_MS: '0' } });
  assert.equal(doc.url, ANNEX);
  assert.match(doc.sections['4.2'].text, /110 mg/);
});

// ── a refused PDF that EMA only re-dates; an annex older than EMA's edition ───
const DRIFT = join(here, '..', 'smpc', 'drift-report.mjs');
const LIST = (updated) => ({ timestamp: '2027-02-01T06:00:00Z', data: [{ type: 'product-information', last_updated_date: updated, document_url: EMA },
  ...Array.from({ length: 1000 }, (_, i) => ({ type: 'product-information', last_updated_date: '2020-01-01T00:00:00Z', document_url: EMA.replace('aumseqa', `m${i}`) }))] });

test('EMA re-dates the refused PDF: recorded once, no weekly download, not "behind"; a later one counts again', () => {
  const annex = old({ url: ANNEX, annexDate: '2026-12-21', euNumbers: ['EU/1/26/2093'] });
  const env = { CHANGED_ONLY: '1', HEAD_SAMPLE: '0', HEAD_RETRY_PAUSE_MS: '0' };
  const first = run({ [EMA]: pdf('EU/1/25/2006/001', STAMP), ...REGISTER }, annex, { env, list: LIST('2027-01-10T08:00:00Z') });
  assert.deepEqual([first.doc.sections['4.1'].text, first.doc.emaRefused, first.doc.emaRefusedWhy], ['Stored text.', '2027-01-10T08:00:00Z', 'watermark']);
  assert.deepEqual([first.drift.behind.length, first.drift.refusedPdf[0].why, first.drift.refusedPdf[0].olderThanEma], [0, 'watermark', false]);
  const second = run({ ...REGISTER }, first.doc, { env, list: LIST('2027-01-10T08:00:00Z') });
  assert.deepEqual([second.doc, second.drift.behind.length], [first.doc, 0]);
  const later = run({ [EMA]: 429, ...REGISTER }, first.doc, { env, list: LIST('2027-01-20T08:00:00Z') });
  assert.equal(later.drift.behind.length, 1);
});

test("an annex older than EMA's scrambled edition is used, marked, and compared where both can be read", () => {
  const env = { CHANGED_ONLY: '1', HEAD_SAMPLE: '0', HEAD_RETRY_PAUSE_MS: '0' };
  const list = LIST('2027-01-10T08:00:00Z');
  const same = run({ [EMA]: garble(own), ...REGISTER, [ANNEX]: own }, null, { env, list });
  assert.deepEqual([same.doc.annexDate, same.doc.emaRefused, same.doc.emaRefusedWhy], ['2026-12-21', '2027-01-10T08:00:00Z', 'scrambled']);
  assert.match(same.log, /::warning::EU label aumseqa: annex of 2026-12-21 is older than EMA's unreadable edition of 2027-01-10; .*4\.1.* identical; 4\.2 not comparable/);
  assert.equal(same.drift.refusedPdf[0].olderThanEma, true);
  const other = run({ [EMA]: garble(own).replace('first-line', 'second-line'), ...REGISTER, [ANNEX]: own }, null, { env, list });
  assert.match(other.log, /4\.1 DIFFER/);
});
