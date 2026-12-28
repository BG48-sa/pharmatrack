// Tests for services/euRegister.ts — EMA's table says authorised, the EU Union Register says ended.
import './_app-modules.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { __setEuRegister, registerEndOf } = await import('../../services/euRegister.ts');

const rw = { st: 'Withdrawn', d: '2026-04-30', dec: 'C(2026) 3038', id: 1668 };
__setEuRegister({ authorised: [
  { n: 'Roctavian', url: 'https://x/EPAR/roctavian', rw },
  { n: 'Ghryvelin (previously Macimorelin Aeterna Zentaris)', url: 'https://x/EPAR/ghryvelin', rw: { st: 'Expired', d: '2019-04-13', id: 1337 } },
  { n: 'Hemgenix', url: 'https://x/EPAR/hemgenix' },
  { n: 'Twin', url: 'https://x/EPAR/twin', rw }, { n: 'Twin', url: 'https://x/EPAR/twin-0' },
] });
const at = (d) => registerEndOf({ emaApprovalDate: '2022-08-24', genericName: '', approvalDate: '', ...d }, (s) => s);

test('both sources are told, with the decision and the register page', () => {
  const e = at({ brandName: 'Roctavian', emaUrl: 'https://x/EPAR/roctavian' });
  assert.equal(e.short, 'EU Register: withdrawn 2026-04-30');
  assert.match(e.text, /as withdrawn \(Commission decision C\(2026\) 3038 of 2026-04-30\)\. EMA’s medicine table still shows it as authorised\./);
  assert.match(e.url, /html\/h1668\.htm$/);
});
test('a US record finds it by name; without a decision none is claimed', () => {
  assert.ok(at({ brandName: 'ROCTAVIAN' }));
  assert.match(at({ brandName: 'Ghryvelin' }).text, /as expired \(entry of 2019-04-13\)/);
});
test('silent for other medicines, namesakes, and records that already say ended or never authorised', () => {
  assert.equal(at({ brandName: 'Hemgenix' }), undefined);
  assert.equal(at({ brandName: 'Twin' }), undefined);
  assert.equal(at({ brandName: 'Twin', emaUrl: 'https://x/EPAR/twin-0' }), undefined);
  assert.equal(at({ brandName: 'Roctavian', statusNote: 'Withdrawn 2026-04-30' }), undefined);
  assert.equal(at({ brandName: 'Roctavian', emaApprovalDate: 'Same substance in EU (Roctavian, 2022-08-24)' }), undefined);
});
