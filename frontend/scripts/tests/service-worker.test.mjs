// public/sw.js — run in a sandbox with a fake Cache Storage and network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fakeCaches } from './_app-modules.mjs';

const BASE = 'https://bg48-sa.github.io/pharmatrack/';
const code = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const SHELL = code.match(/CACHE_NAME = '([^']+)'/)[1];
const DATA = `${BASE}data/ema-medicines.json`;

const worker = (seed, fetch) => {
  const on = {};
  const caches = fakeCaches(seed, BASE);
  // The worker resolves './…' against its own address; node's Request cannot.
  const Req = class extends Request { constructor(u, o) { super(new URL(u, BASE), o); } };
  const self = { addEventListener: (t, f) => { on[t] = f; }, location: new URL(`${BASE}sw.js`), skipWaiting: async () => {}, clients: { claim: async () => {} } };
  runInNewContext(code, { self, caches, fetch, Request: Req, Response, Headers, URL, Promise });
  return {
    caches,
    install: async () => { let p; on.install({ waitUntil: (x) => { p = x; } }); await p; },
    activate: async () => { let p; on.activate({ waitUntil: (x) => { p = x; } }); await p; },
    get: async (url, mode) => {
      let p;
      on.fetch({ request: { url, method: 'GET', mode }, respondWith: (x) => { p = x; } });
      const res = await p;
      await new Promise((r) => setTimeout(r, 5)); // background cache writes
      return res;
    },
  };
};

test('activation deletes only this app\'s obsolete shell caches', async () => {
  const w = worker({ 'pharmatrack-cache-v5': {}, [SHELL]: {}, 'dr-verified-release': {}, 'fuerteventura-v10': {}, 'lotto-duell': {} }, async () => new Response(''));
  await w.activate();
  assert.deepEqual((await w.caches.keys()).sort(), ['dr-verified-release', 'fuerteventura-v10', 'lotto-duell', SHELL].sort());
});

test('429 / 503 / no network: the saved copy is served, and marked', async () => {
  for (const net of [async () => new Response('no', { status: 429 }), async () => new Response('no', { status: 503 }), async () => { throw new TypeError('offline'); }]) {
    const res = await worker({ [SHELL]: { [DATA]: '{"a":1}' } }, net).get(DATA);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-DrugRadar-Cache'), 'fallback');
    assert.equal(await res.text(), '{"a":1}');
  }
});

test('nothing saved: the refusal is passed on, never an empty success', async () => {
  const other = { 'another-app': { [DATA]: 'foreign' } };
  assert.equal((await worker(other, async () => new Response('no', { status: 503 })).get(DATA)).status, 503);
  assert.equal((await worker(other, async () => { throw new TypeError('offline'); }).get(DATA)).type, 'error');
});

test('a fresh answer is unmarked and saved; a 404 is an answer, not an outage', async () => {
  const w = worker({ [SHELL]: { [DATA]: 'old' } }, async () => new Response('new'));
  const res = await w.get(DATA);
  assert.equal(res.headers.get('X-DrugRadar-Cache'), null);
  assert.equal(await res.text(), 'new');
  assert.equal(await (await (await w.caches.open(SHELL)).match(DATA)).text(), 'new');
  assert.equal((await worker({ [SHELL]: { [DATA]: 'old' } }, async () => new Response('gone', { status: 404 })).get(DATA)).status, 404);
});

test('the page itself opens from the saved shell while the server refuses', async () => {
  const res = await worker({ [SHELL]: { [BASE]: '<html>app' } }, async () => new Response('busy', { status: 503 })).get(BASE, 'navigate');
  assert.equal(await res.text(), '<html>app');
});

test('install saves the JS and CSS that index.html names, so one visit is enough for an outage', async (t) => {
  const html = '<script type="module" src="/pharmatrack/assets/index-A1.js"></script><link rel="stylesheet" href="./assets/index-B2.css">';
  t.mock.method(globalThis, 'fetch', async (r) => new Response(String(r.url || r).endsWith('index.html') ? html : 'x'));
  const w = worker({}, async () => new Response('busy', { status: 503 }));
  await w.install();
  for (const f of ['index-A1.js', 'index-B2.css']) assert.equal(await (await w.get(`${BASE}assets/${f}`)).text(), 'x');
});
