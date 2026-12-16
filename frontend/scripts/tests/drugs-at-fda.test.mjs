// services/drugsAtFda.ts — FDA links by application number (FDA's name-search URL stopped working).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fdaLinkFor, setFdaApplications } from '../../services/drugsAtFda.ts';

test('a known product opens its own application page', () => {
  setFdaApplications('recent', [['VELEXBRU', 'NDA219758'], ['Broken', 'n/a']]);
  setFdaApplications('labels', [['KEYTRUDA', 'BLA125514'], ['Reclast', 'NDA021817']]);
  assert.match(fdaLinkFor('Velexbru').url, /event=overview\.process&ApplNo=219758$/);
  assert.match(fdaLinkFor('Keytruda®').url, /ApplNo=125514$/);
  assert.match(fdaLinkFor('Reclast').url, /ApplNo=021817$/);          // six digits, leading zero kept
  assert.match(fdaLinkFor('Other', 'NDA20000').url, /ApplNo=020000$/); // the record's own number wins
});

test('an unknown product gets the search page and an honest label, never the dead search URL', () => {
  const l = fdaLinkFor('Broken');
  assert.equal(l.label, 'Search Drugs@FDA by name');
  assert.doesNotMatch(l.url, /BasicSearch/);
});

test('CBER cell and gene therapies are not in Drugs@FDA', () => {
  setFdaApplications('cgt', [['Casgevy', 'BLA125787']]);
  assert.match(fdaLinkFor('Casgevy', 'BLA125787').url, /approved-cellular-and-gene-therapy-products$/);
});
