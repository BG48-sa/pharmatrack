"""source-freshness.py — coverage checks: what is MISSING, by name (review of 14.12.2026)."""
import datetime as dt
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _helpers import load_script  # noqa: E402
from test_build_ema_data import medicine, write_report  # noqa: E402

fresh = load_script('source-freshness.py')
ann = load_script('build-announcements.py')
NOW = dt.datetime(2026, 12, 14, 8, tzinfo=dt.timezone.utc)
ROSTER = {'2026': [{'brandName': 'Ekitna', 'genericName': 'bezuclastinib', 'approvalDate': '2026-11-24'}]}
VELEXBRU = {'items': [{'orig': '20261203', 'cls': 'TYPE 1', 'application_number': 'NDA219758',
                       'products': [{'brand_name': 'VELEXBRU', 'active_ingredients': [{'name': 'TIRABRUTINIB'}]}]}]}
PDCD = {'title': 'FDA Approves First Treatment for Primary Pyruvate Dehydrogenase Complex Deficiency', 'date': '2026-12-11', 'source': 'FDA', 'names': []}
KINDOSYS = {'title': 'FDA Approves Kindosys (sodium dichloroacetate) for the Treatment of Primary Pyruvate Dehydrogenase Complex Deficiency',
            'date': '2026-12-14', 'source': 'Drugs.com', 'names': ['dichloroacetate', 'kindosys']}


def missing(items, us=VELEXBRU):
    return fresh.novel_roster_missing(ROSTER, '2026-11-24', us, {'items': items}, {}, NOW, False)


class NovelRosterTests(unittest.TestCase):
    def test_unnamed_fda_first_treatment_is_counted(self):
        # the snapshot of 14.12.2026 08:18: Drugs.com had no headline yet, FDA's named no drug
        got = missing([PDCD])
        self.assertEqual([m['date'] for m in got], ['2026-12-11', '2026-12-03'])
        self.assertTrue(got[0]['unnamed'])
        self.assertIn('Pyruvate', got[0]['name'])
        self.assertIn('Velexbru', got[1]['name'])

    def test_same_approval_from_two_feeds_is_one_gap_with_fdas_date(self):
        items = [dict(KINDOSYS), dict(PDCD, names=[])]
        ann.name_unnamed(items)
        self.assertEqual((items[1]['names'], items[1]['namesFrom']), (KINDOSYS['names'], 'Drugs.com'))
        self.assertEqual(items[1]['nameLabel'], 'Kindosys (sodium dichloroacetate)')
        self.assertEqual([(m['name'], m['date']) for m in missing(items, {})], [('Kindosys (sodium dichloroacetate)', '2026-12-11')])

    def test_first_generic_is_not_a_novel_drug(self):
        self.assertEqual(missing([dict(PDCD, title='FDA Approves First Generic Progesterone Vaginal Gel')], {}), [])


class AnnouncementNameTests(unittest.TestCase):
    def test_no_name_is_borrowed_from_another_event(self):
        far = dict(PDCD, names=[])
        items = [far, dict(KINDOSYS, date='2026-12-20')]                         # too far apart
        ann.name_unnamed(items)
        self.assertEqual(far['names'], [])
        glp = {'title': 'FDA Approves New Oral GLP-1 Treatment for Type 2 Diabetes Mellitus', 'date': '2026-12-11', 'source': 'FDA', 'names': []}
        two = [{'title': f'FDA Approves {b} (x) for Adults with Type 2 Diabetes', 'date': '2026-12-11', 'source': 'Drugs.com', 'names': [b]} for b in ('aaaa', 'bbbb')]
        ann.name_unnamed([glp, *two])                                             # two candidates: ambiguous
        self.assertEqual(glp['names'], [])

    def test_salt_is_never_the_name(self):
        self.assertEqual(ann.extract_names('FDA Approves Kindosys (sodium dichloroacetate) for PDCD'), ['dichloroacetate', 'kindosys'])


class EmaCoverageTests(unittest.TestCase):
    def check(self, rows, ema):
        with tempfile.TemporaryDirectory() as d:
            x = os.path.join(d, 'ema.xlsx')
            write_report(x, rows)
            return fresh.ema_coverage(x, ema)

    def test_gaps_are_named_with_id_and_reason(self):
        day = dt.datetime(2026, 12, 10)
        rows = [medicine('Tachyx', 'EMEA/H/C/006292', 'Opinion', opinion='Positive', ec_date=day),
                medicine('Good', 'EMEA/H/C/1', 'Authorised', ma_date=day),
                medicine('Nope', 'EMEA/H/C/2', 'Opinion', opinion='Negative', op_date=day),
                medicine('Odd', 'EMEA/H/C/3', 'Paused', ma_date=day)]
        ema = {'authorised': [{'num': 'EMEA/H/C/1'}], 'pipeline': [{'num': 'EMEA/H/C/2'}], 'gone': []}
        gaps, checked = self.check(rows, ema)
        by = {g['name']: g for g in gaps}
        self.assertEqual((checked, sorted(by)), (4, ['Nope', 'Odd', 'Tachyx']))
        self.assertEqual(by['Tachyx']['id'], 'EMEA/H/C/006292')
        self.assertIn('no opinion date', by['Tachyx']['reason'])
        self.assertIn('shown as pipeline instead', by['Nope']['reason'])          # a negative opinion must never be "expected"
        self.assertIn('unknown to the parser', by['Odd']['reason'])


class ManualCheckTests(unittest.TestCase):
    def cdx(self, checked):
        s = fresh.Source('fda_cdx_list', 'CDx', '')
        body = {'results': [{'pma_number': 'P1', 'supplement_number': 'S1', 'decision_date': '2026-11-05', 'trade_name': 'Test'}]}
        fresh.check_cdx_probe(s, body, {'listDate': '2026-11-03', 'devices': []}, NOW, {'checked': checked, 'pageDate': '2026-11-03'})
        return s.status

    def test_fdas_own_delay_is_not_our_gap_but_only_for_a_recent_comparison(self):
        self.assertEqual(self.cdx('2026-12-13'), 'OK')
        self.assertEqual(self.cdx('2026-11-04'), 'STALE')                          # page read before the decision

    def test_fewer_rows_than_fdas_page_is_stale(self):
        s = fresh.Source('fda_cber_cgt', 'CBER', '')
        fresh.check_manual(s, {'fda_cber_cgt': {'checked': '2026-12-13', 'count': 55}}, 54)
        self.assertEqual(s.status, 'STALE')


if __name__ == '__main__':
    unittest.main()
