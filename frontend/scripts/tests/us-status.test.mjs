// services/usStatus.ts — one FDA status for the detail sheet, access ladder, compare, share text and PDF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeUsStatus, isOtherPresentation, setUsLabelProducts } from '../../services/usStatus.ts';

const epar = (slug) => `https://www.ema.europa.eu/en/medicines/human/EPAR/${slug}`;
const FIRST = { kebilidi: '2024-11-13' };
const RECENT = { pebrilzo: [{ d: '2026-11-12', app: 'BLA761999' }], wegovy: [{ d: '2025-12-22', app: 'NDA218316' }] };
const dates = { first: (b) => FIRST[b.toLowerCase()], recent: (b) => RECENT[b.toLowerCase()] || [] };
const status = (d) => describeUsStatus({ approvalDate: 'N/A', ...d }, (iso) => iso, dates);

setUsLabelProducts({
  tecvayli: { brand: 'TECVAYLI', match: 'brand', app: 'BLA761291' },
  forxiga: { brand: 'FARXIGA', match: 'brand', app: 'NDA202293' },
  'skytrofa-previously-lonapegsomatropin-ascendis-pharma': { brand: 'Skytrofa', match: 'brand', app: 'BLA761177' },
  upstaza: { brand: 'KEBILIDI', match: 'brand', app: 'BLA125722' },
  wegovy: { brand: 'WEGOVY', match: 'brand', app: 'NDA215256' },
  ozempic: { brand: 'OZEMPIC', match: 'brand', app: 'NDA209637' },
  kizfizo: { brand: 'TEMODAR', match: 'substance' },
  xigduo: { brand: 'XIGDUO XR', match: 'brand', app: 'NDA205649' },
  travatan: { brand: 'Travatan Z', match: 'brand', app: 'NDA021994' },
  voxzogo: { brand: 'VOXZOGO 0.4mg', match: 'brand', app: 'NDA214938' },
  padcev: { brand: 'PADCEV EJFV', match: 'brand', app: 'BLA761137', usGeneric: 'ENFORTUMAB VEDOTIN' },
  pombiliti: { brand: 'POMBILITI ATGA', match: 'brand', app: 'BLA761204', usGeneric: 'CIPAGLUCOSIDASE ALFA-ATGA' },
  suliqua: { brand: 'Soliqua 100/33', match: 'brand', app: 'BLA208673' },
  gohibic: { brand: 'GOHIBIC', match: 'brand' },
});

test('a same-product US label: approved, with its application, and the missing date is said', () => {
  const s = status({ brandName: 'Tecvayli', emaUrl: epar('tecvayli') });
  assert.equal(s.state, 'undated');
  assert.equal(s.app, 'BLA761291');
  assert.match(s.text, /Approved \(BLA761291\) — approval date not in app data/);
  assert.equal(s.date, undefined);
});

test('another US name is told; "(previously …)" names are the same medicine', () => {
  assert.match(status({ brandName: 'Forxiga', emaUrl: epar('forxiga') }).text, /^Approved as FARXIGA \(NDA202293\)/);
  assert.equal(status({ brandName: 'Skytrofa (previously Lonapegsomatropin Ascendis Pharma)', emaUrl: epar('skytrofa-previously-lonapegsomatropin-ascendis-pharma') }).app, 'BLA761177');
  assert.match(status({ brandName: 'Upstaza', emaUrl: epar('upstaza') }).text, /^Approved 2024-11-13 as KEBILIDI$/);
});

test('a same-substance label, or the EMA page of another product, is no approval of this one', () => {
  assert.equal(status({ brandName: 'Kizfizo', emaUrl: epar('kizfizo') }).state, 'none');
  assert.equal(status({ brandName: 'Rybelsus', emaUrl: epar('ozempic') }).state, 'none');
  assert.equal(status({ brandName: 'Libmeldy', approvalDate: 'Same substance in US (Lenmeldy, 2024-03-18)' }).state, 'substance');
});

test('a US label without an approval application is not an approval (emergency use)', () => {
  const s = status({ brandName: 'Gohibic', emaUrl: epar('gohibic') });
  assert.equal(s.state, 'none');
  assert.match(s.note, /emergency use/);
});

test('dates: the record\'s own wins; a newer application of an old brand is not its first approval', () => {
  assert.equal(status({ brandName: 'Tecvayli', approvalDate: '2022-10-25' }).date, '2022-10-25');
  assert.equal(status({ brandName: 'Wegovy', emaUrl: epar('wegovy') }).state, 'undated');
  assert.equal(status({ brandName: 'Pebrilzo', emaUrl: epar('pebrilzo') }).date, '2026-11-12');
});

test('an added name part (XR, Z) is a related product, not "Approved as"', () => {
  for (const [n, us] of [['Xigduo', 'XIGDUO XR'], ['Travatan', 'Travatan Z']]) {
    const s = status({ brandName: n, emaUrl: epar(n.toLowerCase()) });
    assert.equal(s.state, 'related');
    assert.match(s.text, new RegExp(`^Related US product: ${us} `));
    assert.match(s.note, /may be another formulation/);
  }
  assert.equal(isOtherPresentation('Forxiga', 'FARXIGA'), false);
  // The US product's own card is that product.
  assert.equal(status({ brandName: 'Xigduo XR' }).state, 'undated');
});

test('strength and the four-letter suffix are no other name', () => {
  for (const n of ['Voxzogo', 'Padcev', 'Pombiliti']) assert.match(status({ brandName: n, emaUrl: epar(n.toLowerCase()) }).text, /^Approved \(/);
  assert.match(status({ brandName: 'Suliqua', emaUrl: epar('suliqua') }).text, /^Approved as Soliqua \(/);
  assert.equal(isOtherPresentation('Gardasil', 'Gardasil 9'), true);   // a number alone can be another product
});
