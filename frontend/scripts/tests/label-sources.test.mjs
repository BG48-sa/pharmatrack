// Label loading (hash first, then readable signs), EU annex source, US products without a label yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import './_app-modules.mjs';

const { loadLabelFile } = await import('../../services/labelFiles.ts');
const { describeEuAnnex, euAnnexFor, setEuLabelIndex } = await import('../../services/euLabelSource.ts');
const { __setLabelQueue } = await import('../../services/labelQueue.ts');
const { __setCgtData, __setUsRecentData, fetchRecentDrugApprovals, searchDrugDatabase } = await import('../../services/fdaService.ts');

test('a label is verified against the stored text and shown with the printed signs', async (t) => {
  const text = JSON.stringify({ sections: { 4.2: { text: 'count is 1.0\uF0CD109/L' } } });
  t.mock.method(globalThis, 'fetch', async () => new Response(text));
  const doc = await loadLabelFile('smpc', 'tecvayli', createHash('sha256').update(text).digest('hex'));
  assert.equal(doc.verified, true);
  assert.equal(doc.sections['4.2'].text, 'count is 1.0×10⁹/L');
});

const MOZOBIL = { source: 'European Commission decision annex (Annex I, SmPC)', url: 'https://ec.europa.eu/anx.pdf', annexDate: '2024-03-14', decision: 'C(2024) 1829', emaRefused: '2025-12-17T16:24:00Z', emaRefusedWhy: 'scrambled' };
test('an SmPC taken from a Commission decision annex says so, and names EMA\'s newer edition', () => {
  const m = describeEuAnnex(MOZOBIL);
  assert.equal(m.newer, true);
  assert.match(m.text, /annex of the European Commission decision C\(2024\) 1829 of 14 Mar 2024, not from EMA.*newer edition \(17 Dec 2025\)/);
  const a = describeEuAnnex({ ...MOZOBIL, annexDate: '2026-12-21', emaRefused: undefined });
  assert.equal(a.newer, false);
  assert.doesNotMatch(a.text, /newer/);
  assert.equal(describeEuAnnex({ source: 'EMA product-information (Annex I, SmPC)' }), null);
});

test('the detail sheet reads this from the label file, without the label queue', async (t) => {
  __setLabelQueue({ generated: '', entries: [] });
  const f = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(MOZOBIL)));
  setEuLabelIndex({ mozobil: {} });
  const d = { emaUrl: 'https://www.ema.europa.eu/en/medicines/human/EPAR/mozobil', indicationNote: 'Wording of SmPC section 4.1' };
  assert.equal((await euAnnexFor(d)).url, MOZOBIL.url);
  assert.match(f.mock.calls[0].arguments[0], /smpc\/mozobil\.json/);
  assert.equal(await euAnnexFor({ ...d, indicationNote: 'Wording of the CHMP opinion' }), null);
  assert.equal(await euAnnexFor({ ...d, emaUrl: d.emaUrl.replace('mozobil', 'other') }), null);
});

test('a CBER approval the queue does not list yet: found, dated, label pending', async (t) => {
  __setLabelQueue({ generated: '', entries: [] });
  const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  __setCgtData({
    BLA125864: { d: day(7), c: 'CAR-T', n: 'Zenddmya', g: 'anitocabtagene autoleucel', m: 'Kite', i: 'Multiple myeloma (accelerated approval).' },
    BLA1: { d: day(400), c: 'CAR-T', n: 'Oldcel', g: 'oldcabtagene', m: 'X', i: 'Lymphoma.' },
  });
  __setUsRecentData({ items: [{ orig: day(30).replaceAll('-', ''), application_number: 'NDA1', products: [{ brand_name: 'OTHER' }] }] });
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 404 }));
  const found = (await searchDrugDatabase('zenddmya')).drugs;
  assert.equal(found.length, 1);
  assert.equal(found[0].fdaApprovalDate, day(7));
  assert.equal(found[0].labelStatus, 'pending');
  assert.match(found[0].labelStatusNote, /not in DrugRadar's data yet.*summary/);
  assert.equal((await fetchRecentDrugApprovals()).drugs[0].brandName, 'Zenddmya');
  assert.equal((await searchDrugDatabase('oldcel')).drugs[0].labelStatus, undefined);
});

test('a refused PDF of another authorisation is not "a newer edition"', () => {
  const a = describeEuAnnex({ ...MOZOBIL, annexDate: '2026-12-21', emaRefused: '2027-01-10T08:00:00Z', emaRefusedWhy: 'watermark' });
  assert.equal(a.newer, false);
  assert.doesNotMatch(a.text, /newer edition/);
});
