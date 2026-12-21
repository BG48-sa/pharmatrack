// Tests for services/euOutlook.ts — a US approval must not hide an EU refusal or a pending EU decision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { __setEuOutlook, euOutlookFor, euOutlookOf } from '../../services/euOutlook.ts';

__setEuOutlook({
  authorised: [{ n: 'Avastin', inn: 'bevacizumab' }, { n: 'Romvimza', inn: 'vimseltinib' }],
  pipeline: [
    { n: 'Tachymist', inn: 'etripamil', op: '2026-12-10', outcome: 'positive' },
    { n: 'Pasatru', inn: 'garetosmab', op: '2026-12-10', outcome: 'positive' },
    { n: 'Bevqolva', inn: 'bevacizumab', bio: true, op: '2026-12-10', outcome: 'positive' },
    { n: 'Combi', inn: 'alphanib;betanib', op: '2026-12-10', outcome: 'positive' },
  ],
  gone: [
    { n: 'Pimjetmi', inn: 'pimicotinib', st: 'Negative CHMP opinion', e: '2026-12-10', url: 'u' },
    { n: 'Oldbrand', inn: 'gammanib', st: 'Withdrawn', e: '2015-01-01' },
  ],
});

test('approved in the US, refused in the EU: both are told', () => {
  assert.deepEqual(euOutlookFor('Pimjetmi', 'pimicotinib'), { state: 'no', text: 'Negative CHMP opinion', date: '2026-12-10', url: 'u' });
});
test('a pending EU decision is pending, never an approval; another product name is stated', () => {
  assert.equal(euOutlookFor('Pasatru', 'garetosmab-abcd').state, 'pending');
  assert.match(euOutlookFor('Cardamyst', 'etripamil').text, /pending \(same substance, as Tachymist\)$/);
});
test('silent where it could mislead', () => {
  assert.equal(euOutlookFor('Lytenava', 'bevacizumab-vikg'), undefined); // substance authorised, pending product is a biosimilar
  assert.equal(euOutlookFor('Newbrand', 'gammanib'), undefined);         // another product's old authorisation ended
  assert.equal(euOutlookFor('Solo', 'alphanib'), undefined);             // only one half of a combination
  assert.equal(euOutlookFor('Unknown', '—'), undefined);
  assert.equal(euOutlookOf({ brandName: 'Pimjetmi', genericName: 'pimicotinib', statusNote: 'Negative CHMP opinion 2026-12-10' }), undefined); // the EU sheet says it already
});
