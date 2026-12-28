// services/liveData.ts — one release at a time: never a mix, never old data posing as a sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fakeCaches } from './_app-modules.mjs';

const LOCAL = 'https://app.test/data/';
const REMOTE = 'https://bg48-sa.github.io/pharmatrack/data/';
const FILES = ['ema-medicines.json', 'novel-approvals.json', 'critical-medicines.json', 'pdufa.json', 'cgt-products.json', 'disease-entities.json',
  'biomarkers.json', 'fda-cdx.json', 'announcements.json', 'us-recent.json', 'pending-labels.json', 'eu-extensions.json'];

/** A small complete release; the EU catalogue names it. */
const release = (id) => {
  const body = {
    'ema-medicines.json': { generated: id, byName: {}, byInn: {}, authorised: [{ n: `Med ${id}`, inn: 'x', d: '2020-01-01', area: '', ind: '' }], pipeline: [], gone: [] },
    'us-recent.json': { items: [] }, 'pending-labels.json': { entries: [] }, 'eu-extensions.json': { items: [] },
    'fda-cdx.json': { entries: [] }, 'announcements.json': { items: [] }, 'pdufa.json': [], 'biomarkers.json': [], 'disease-entities.json': [],
    'critical-medicines.json': { medicines: [] }, 'novel-approvals.json': {}, 'cgt-products.json': {},
  };
  const texts = Object.fromEntries(FILES.map((f) => [f, JSON.stringify({ ...body[f], ...(Array.isArray(body[f]) ? {} : { rel: id }) })]));
  const files = Object.fromEntries(FILES.map((f) => [f, createHash('sha256').update(texts[f]).digest('hex')]));
  return { ...texts, 'release.json': JSON.stringify({ id, generated: `${id}T00:00:00Z`, files }) };
};
const at = (base, files) => Object.fromEntries(Object.entries(files).map(([f, t]) => [base + f, t]));

let n = 0;
/** Fresh module instance = one app start. `net(url)` → Response. */
const start = async (net, stored = {}) => {
  globalThis.caches = fakeCaches(stored);
  globalThis.fetch = async (u) => net(String(u));
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  await import('./_app-modules.mjs');
  const live = await import(`../../services/liveData.ts?${++n}`);
  const { recentApprovals, __setEmaData } = await import('../../services/emaService.ts');
  __setEmaData({ generated: '', byName: {}, byInn: {}, authorised: [], pipeline: [], gone: [] });
  return { live, shown: () => recentApprovals('', 'all', 5).map((m) => m.n) };
};
const refuse = () => new Response('busy', { status: 503 });
const serve = (files, headers) => (u) => (files[u] != null ? new Response(files[u], { headers }) : refuse());
const SAVED = { 'X-DrugRadar-Cache': 'fallback' };

test('a verified live release is applied, stored, and counts as a sync', async () => {
  const { live, shown } = await start(serve({ ...at(LOCAL, release('2')), ...at(REMOTE, release('3')) }));
  await live.refreshLiveData();
  assert.deepEqual(shown(), ['Med 3']);
  assert.equal(live.getReleaseInfo().id, '3');
  assert.ok(live.getLastRefresh());
  assert.equal(live.liveRefreshFailed(), false);
  assert.ok(globalThis.caches.stores.has('dr-verified-release'));
});

test('server refuses everything: the last verified release, reported as saved data', async () => {
  const { live, shown } = await start(refuse, { 'dr-verified-release': at(REMOTE, release('1')) });
  await live.refreshLiveData();
  assert.deepEqual(shown(), ['Med 1']);
  assert.equal(live.getReleaseInfo().id, '1');
  assert.equal(live.getLastRefresh(), null);
  assert.equal(live.liveRefreshFailed(), true);
});

test('saved copies from the service worker are not a sync', async () => {
  const r = release('1');
  const { live, shown } = await start(serve({ ...at(LOCAL, r), ...at(REMOTE, r) }, SAVED));
  await live.refreshLiveData();
  assert.deepEqual(shown(), ['Med 1']);
  assert.equal(live.getLastRefresh(), null);
  assert.equal(live.liveRefreshFailed(), true);
});

test('saved copies of two releases are never combined', async () => {
  const mixed = { ...release('1'), 'cgt-products.json': release('2')['cgt-products.json'] };
  const { live, shown } = await start(serve(at(LOCAL, mixed), SAVED));
  assert.equal(await live.primeBundledData(), 0);
  assert.deepEqual(shown(), []);
  // … nor is a half-written release cache a release.
  const second = await start(refuse, { 'dr-verified-release': at(REMOTE, mixed) });
  assert.equal(await second.live.refreshLiveData(), 0);
  assert.deepEqual(second.shown(), []);
});

test('first start with one file refused and nothing stored: nothing is applied (retry state), and a retry works', async () => {
  const one = at(LOCAL, release('2'));
  delete one[`${LOCAL}pdufa.json`];
  let files = one;
  const { live, shown } = await start((u) => serve(files)(u));
  assert.equal(await live.refreshLiveData(), 0);
  assert.deepEqual(shown(), []);
  files = at(REMOTE, release('2'));
  assert.ok(await live.refreshLiveData());
  assert.deepEqual(shown(), ['Med 2']);
});

test('a stored release older than the shipped data does not replace it', async () => {
  const { live, shown } = await start(serve(at(LOCAL, release('5'))), { 'dr-verified-release': at(REMOTE, release('4')) });
  await live.refreshLiveData();
  assert.deepEqual(shown(), ['Med 5']);
  assert.equal(live.getReleaseInfo().id, '5');
});
