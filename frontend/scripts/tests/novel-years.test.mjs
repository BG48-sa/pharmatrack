// services/novelApprovals.ts — the Novel tab across the year change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_app-modules.mjs';

const { __setNovelData, novelTabYears, missingForYear } = await import('../../services/novelApprovals.ts');
const row = (d) => ({ no: 1, brandName: 'X', genericName: 'x', approvalDate: d, indication: '' });
const DEC = { name: 'Decavio', date: '2026-12-30' };
const JAN = { name: 'Janexio', date: '2027-01-08' };
const lists = { 2025: [row('2025-12-19')], 2026: [row('2026-12-18')] };
const under = (year, items) => missingForYear(items, year, novelTabYears(items)).map((m) => m.name);

test('first approval of a new year without a list: its own tab, not last year\'s', () => {
  __setNovelData(lists);
  assert.deepEqual(novelTabYears([JAN, DEC]), ['2027', '2026', '2025']);
  assert.deepEqual(under('2027', [JAN, DEC]), ['Janexio']);
  assert.deepEqual(under('2026', [JAN, DEC]), ['Decavio']);
});

test('a December approval stays under December\'s year when the new list exists', () => {
  __setNovelData({ ...lists, 2027: [row('2027-01-08')] });
  assert.deepEqual(novelTabYears([DEC]), ['2027', '2026', '2025']);
  assert.deepEqual(under('2026', [DEC]), ['Decavio']);
  assert.deepEqual(under('2027', [DEC]), []);
});

test('an empty list opens no tab; an undated or very old item stays visible under the newest', () => {
  __setNovelData({ ...lists, 2027: [] });
  assert.deepEqual(novelTabYears([]), ['2026', '2025']);
  assert.deepEqual(novelTabYears([JAN]), ['2027', '2026', '2025']);
  assert.deepEqual(under('2026', [{ name: 'A', date: null }, { name: 'B', date: '2019-01-01' }]), ['A', 'B']);
});
