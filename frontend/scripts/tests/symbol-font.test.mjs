// services/symbolFont.ts — the signs the PDF text extraction left as private-use codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readableSymbols, restoreSymbols, UNREADABLE } from '../../services/symbolFont.ts';

test('Tecvayli 4.2: "1.0 × 10⁹/L" is no longer "1.0109/L"', () => {
  assert.equal(readableSymbols('absolute neutrophil count is 1.0\uF0CD109/L or higher'), 'absolute neutrophil count is 1.0×10⁹/L or higher');
  assert.equal(readableSymbols('ALT greater than 3 \uF0CD ULN, and total'), 'ALT greater than 3 × ULN, and total');   // Akeega
  assert.equal(readableSymbols('platelets < 100 x 109/L'), 'platelets < 100 x 10⁹/L');
});

test('comparison signs, units and Greek letters', () => {
  assert.equal(readableSymbols('recovers to\uF020\uF0A3 Grade 1 (\uF03E 3.0 to \uF0A3 20 \uF0B4 ULN)'), 'recovers to ≤ Grade 1 (> 3.0 to ≤ 20 × ULN)');
  assert.equal(readableSymbols('GFR \uF0B3 60 to \uF03C 90; 8.0 \uF0B1 4.6 \uF06Dg/ml; PPAR\uF067'), 'GFR ≥ 60 to < 90; 8.0 ± 4.6 µg/ml; PPARγ');
  assert.equal(readableSymbols('body weights of 36.9\uF02D123 kg'), 'body weights of 36.9-123 kg');   // a dash, not "minus 123"
});

test('codes with two meanings: decided by the context, otherwise a visible mark', () => {
  assert.equal(readableSymbols('about 80\uF025.'), 'about 80%.');
  assert.equal(readableSymbols('Sitagliptin 100 mg once daily\uF025'), 'Sitagliptin 100 mg once daily‖');
  assert.equal(readableSymbols('human IgG1\uF06C antibody'), 'human IgG1λ antibody');
  assert.equal(readableSymbols('\uF8E7\uF06C\uF8E7 Nivolumab'), '—●— Nivolumab');
  assert.equal(readableSymbols('1.20 m\uF032) and (95 % \uF034 CI)'), `1.20 m²) and (95 % ${UNREADABLE} CI)`);
  assert.equal(readableSymbols('dose \uF0CD given'), `dose ${UNREADABLE} given`);
  assert.equal(readableSymbols('new \uF0FE code'), `new ${UNREADABLE} code`);
});

test('ordinary text is untouched; numbers without "× … per litre" get no exponent', () => {
  for (const t of ['109/L of something', 'a 5 x 10 cm patch', '2 x 106 cells', '≥ 5 % (N=109)\n\ttab']) assert.equal(readableSymbols(t), t);
  assert.deepEqual(restoreSymbols({ a: ['\uF0B3 5'], n: 1, z: null }), { a: ['≥ 5'], n: 1, z: null });
});

// Passages copied from stored labels on 28.12.2026. Never read smpc-data/ here: the daily job changes it.
const PASSAGES = [
  ['Absolute neutrophil count less than 0.5\uF0CD109/L', 'Absolute neutrophil count less than 0.5×10⁹/L'],                       // Tecvayli 4.2
  ['urrent elevation of ALT > 3 \uF0CD ULN and a total bilirubin > 2 \uF0CD ULN', 'urrent elevation of ALT > 3 × ULN and a total bilirubin > 2 × ULN'],   // Akeega 4.4
  ['until \uF028\uF03C 25 000/mm3)', 'until (< 25 000/mm3)'],                                                                // Kadcyla 4.2
  ['Fever \uF0B3 38 \uF0B0C \uF0B7 Interrupt', 'Fever ≥ 38 °C • Interrupt'],                                                  // Columvi 4.2
  ['[\uF061]2-antiplasmin, IFN-\uF061, HOMA-\uF062, AUC(0-\uF074), AUC0-\uF0A5', '[α]2-antiplasmin, IFN-α, HOMA-β, AUC(0-τ), AUC0-∞'],
  ['- - -\uF0A6- - - Placebo', '- - -○- - - Placebo'],                                                                      // Opdivo 5.1
];
test('passages of real labels: every sign back, no digit changed', () => {
  for (const [stored, shown] of PASSAGES) {
    assert.equal(readableSymbols(stored), shown);
    assert.equal(shown.normalize('NFKD').replace(/\D/g, ''), stored.replace(/\D/g, ''));
  }
});
