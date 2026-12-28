"""build-cdx-data.py — documented corrections to FDA's companion-diagnostics table,
checked on the shipped snapshot by FULL submission number (review of 28.12.2026)."""
import copy
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _helpers import load_script  # noqa: E402

cdx = load_script('build-cdx-data.py')
with open(os.path.join(cdx.HERE, '..', 'fda-cdx.json'), encoding='utf-8') as f:
    DATA = json.load(f)
with open(cdx.RAW, encoding='utf-8') as f:
    RAW = json.load(f)
with open(cdx.FIXES, encoding='utf-8') as f:
    FIXES = {k: v for k, v in json.load(f).items() if k != '_about'}


def rows(num):
    return [(d, a) for d in DATA['devices'] for a in d['auths'] if a['num'] == num]


class SubmissionTests(unittest.TestCase):
    def one(self, num):
        got = rows(num)
        self.assertEqual(len(got), 1, num)
        return got[0]

    def test_itovebi_tissue_and_liquid_tests_stay_distinct(self):
        d, a = self.one('P170019/S062')
        self.assertEqual((d['name'], a['sample'], a['drugs'][0]['b']), ('FoundationOne CDx', 'Tissue', 'Itovebi'))
        self.assertEqual(a['fix']['raw'], {'sample': 'Plasma'})
        d, a = self.one('P190032/S023')
        self.assertEqual((d['name'], a['sample'], a['drugs'][0]['b']), ('FoundationOne Liquid CDx', 'Plasma', 'Itovebi'))
        self.assertNotIn('fix', a)

    def test_ziihera_ish_measures_amplification_and_ihc_protein(self):
        d, a = self.one('P190031/S016')
        self.assertEqual((d['method'], a['sample'], a['det']), ('ISH', 'Tissue', 'HER-2/neu (ERBB2) gene amplification'))
        self.assertIn('tislelizumab-jsgr', a['drug'])
        self.assertIn('Gastroesophageal adenocarcinoma', a['ind'])
        self.assertEqual((a['apps'], a['drugs']), (['BLA 761416'], [{'b': 'Ziihera', 'g': 'zanidatamab-hrii'}]))
        self.assertEqual(a['fix']['raw']['det'], 'HER-2 protein overexpression')
        d, a = self.one('P990081/S060')
        self.assertEqual((d['method'], a['sample'], a['det']), ('IHC', 'Tissue', 'HER-2 protein overexpression'))

    def test_other_corrected_rows(self):
        for num, sample in (('P210001', 'Tissue'), ('P210001/S001', 'Tissue'), ('DEN130012 / K124065', 'No specimen (MRI scan)')):
            self.assertEqual(self.one(num)[1]['sample'], sample, num)

    def test_methods_read_in_fdas_orders(self):
        for num, method in (('DEN260027', 'Immunoassay (ECL)'), ('P190033', 'Immunoassay (ECL)'),
                            ('H230005', 'Cell-based neutralisation assay'), ('P250002', 'Immunoassay (ELISA)')):
            self.assertEqual(self.one(num)[0]['method'], method, num)

    def test_a_plasma_and_a_tissue_approval_of_one_device(self):
        self.assertEqual((self.one('P240040/S005')[1]['sample'], self.one('P260014')[1]['sample']), ('Tissue', 'Plasma'))


class CorrectionTests(unittest.TestCase):
    def test_every_correction_is_applied_and_points_to_fda(self):
        self.assertEqual({a['num'] for d in DATA['devices'] for a in d['auths'] if 'fix' in a}, set(FIXES))
        for num, f in FIXES.items():
            self.assertTrue(f['src'].startswith('https://www.accessdata.fda.gov/'), num)
            self.assertEqual(set(f['from']), set(f['to']), num)

    def test_raw_extract_stays_verbatim(self):
        raw = {r[5].split('\n')[0]: r for r in RAW['rows']}
        self.assertTrue(raw['P170019/S062'][1].endswith('Plasma'))
        self.assertEqual(raw['P190031/S016'][4], 'HER-2 protein overexpression')

    def test_correction_steps_aside_when_fda_changes_its_page(self):
        a = {'num': 'P170019/S062', 'sample': 'Tissue'}
        self.assertEqual(cdx.apply_fix(a, 'FoundationOne CDx', FIXES), 'outdated')
        self.assertEqual(a, {'num': 'P170019/S062', 'sample': 'Tissue'})

    def test_shipped_list_is_consistent_and_a_new_slip_is_caught(self):
        self.assertEqual(cdx.inconsistencies(DATA['devices']), [])
        for num, field, value, reason in (('P170019/S062', 'sample', 'Plasma', 'tissue and for plasma'),
                                          ('P190031/S016', 'det', 'HER-2 protein overexpression', 'ISH with'),
                                          ('P190032/S023', 'sample', 'Tissue', 'liquid-biopsy'),
                                          ('P990081/S060', 'det', 'HER-2/neu (ERBB2) gene amplification', 'IHC with'),
                                          ('P210001', 'sample', '', 'no sample type')):
            devices = copy.deepcopy(DATA['devices'])
            for d in devices:
                for a in d['auths']:
                    if a['num'] == num:
                        a[field] = value
            self.assertTrue(any(reason in x and x.startswith(num + ' ') for x in cdx.inconsistencies(devices)), num)


if __name__ == '__main__':
    unittest.main()
