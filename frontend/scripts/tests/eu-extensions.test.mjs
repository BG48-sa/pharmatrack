// Tests for services/euExtensions.ts — new EU uses before the label changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { __setEuExtensions, changedParagraphs, describeExtension, extensionsFor, spelledOut } from '../../services/euExtensions.ts';

const item = (o) => ({ key: 'k', num: 'n', slug: 'alpha', name: 'Alpha', kind: 'opinion', date: '2026-12-10', url: 'u', proc: null, change: 'new indication', text: null, decided: null, state: 'pending', ...o });

test('found by the EMA page address; a use the label already carries is not announced', () => {
  __setEuExtensions({ generated: '2026-12-16', items: [item({}), item({ key: 'd', state: 'done' }), item({ key: 'o', slug: 'other' })] });
  assert.deepEqual(extensionsFor('https://www.ema.europa.eu/en/medicines/human/EPAR/alpha').map((e) => e.key), ['k']);
  assert.equal(extensionsFor('https://www.ema.europa.eu/en/medicines/human/EPAR/alpha-previously-beta').length, 1);
  assert.deepEqual(extensionsFor(undefined), []);
});

test('an opinion is never worded as an approval, and an uncertain decision says so', () => {
  const p = describeExtension(item({}), '2026-12-16');
  assert.match(p.title, /^New use recommended — EU decision pending$/);
  assert.match(p.note, /Not approved yet.*15 Feb 2027/);
  assert.match(describeExtension(item({}), '2027-03-01').note, /none is in the Commission's register/);
  assert.match(describeExtension(item({ state: 'unknown' })).title, /not confirmed/);
  assert.match(describeExtension(item({ state: 'decided', decided: '2026-12-11', change: 'change to an existing indication' })).title, /^Change of use — decided by the European Commission on 11 Dec 2026/);
});

test('removed words stay recognisable in plain text; long wordings show the changed part first', () => {
  const changed = [['', 'patients from '], ['o', '28 days '], ['n', 'birth'], ['', ' to 18 years']];
  assert.equal(spelledOut(changed), 'patients from [removed: 28 days] [new: birth] to 18 years');
  const long = [[['', 'x'.repeat(700)]], changed];
  assert.deepEqual(changedParagraphs(long), { shown: [changed], more: true });
  assert.deepEqual(changedParagraphs([changed]), { shown: [changed], more: false });
  assert.equal(changedParagraphs([long[0]]).more, false); // nothing marked: nothing may be hidden
});
