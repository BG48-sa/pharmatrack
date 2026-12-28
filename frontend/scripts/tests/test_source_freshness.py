"""source-freshness.py — coverage checks: what is MISSING, by name (review of 14.12.2026)."""
import datetime as dt
import json
import os
import subprocess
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


    def test_first_january_entry_does_not_hide_a_december_approval(self):
        dec = {'title': 'FDA Approves Decavio (decanatinib) for Test Disease', 'date': '2026-12-30', 'source': 'Drugs.com', 'names': ['decanatinib', 'decavio']}
        jan = {'2027': [{'brandName': 'Janexio', 'genericName': 'janexostat', 'approvalDate': '2027-01-08'}]}
        now = dt.datetime(2027, 1, 9, 8, tzinfo=dt.timezone.utc)
        got = lambda roster, newest: [m['name'] for m in fresh.novel_roster_missing(roster, newest, {}, {'items': [dec]}, {}, now, False)]  # noqa: E731
        self.assertEqual(got(ROSTER, '2026-11-24'), ['Decavio (decanatinib)'])
        self.assertEqual(got({**ROSTER, **jan}, '2027-01-08'), ['Decavio (decanatinib)'])
        listed = {'2026': ROSTER['2026'] + [{'brandName': 'Decavio', 'genericName': 'decanatinib', 'approvalDate': '2026-12-30'}]}
        self.assertEqual(got({**listed, **jan}, '2027-01-08'), [])

    def test_cell_and_gene_therapies_are_not_on_cders_roster(self):
        self.assertEqual(missing([ZENDDMYA], {}), [])


# Drugs.com's headline of 22.12.2026 as it stood in announcements.json.
ZENDDMYA = {'title': 'FDA Approves Zenddmya (anitocabtagene autoleucel) CAR T-Cell Therapy for Relapsed or Refractory Multiple Myeloma',
            'date': '2026-12-22', 'source': 'Drugs.com', 'names': ['anitocabtagene', 'autoleucel', 'zenddmya']}
CGT = {'BLA125746': {'d': '2022-02-28', 'n': 'Carvykti', 'g': 'ciltacabtagene autoleucel'},
       'BLA125694': {'d': '2019-05-24', 'n': 'Zolgensma', 'g': 'onasemnogene abeparvovec-xioi'},
       'BLA125825': {'d': '2026-10-30', 'n': 'Voceryq', 'g': 'doruxapapogene ralaplasmid and lalikinogene sifuplasmid-gxfd'}}


class CberGapTests(unittest.TestCase):
    def gap(self, items, cgt=CGT, **kw):
        return fresh.cber_missing(cgt, {'items': items}, VELEXBRU, ROSTER, **kw)

    def test_zenddmya_would_have_been_caught_on_the_day_of_its_headline(self):
        self.assertEqual(self.gap([ZENDDMYA]), [{'name': 'Zenddmya (anitocabtagene autoleucel)', 'date': '2026-12-22', 'via': 'Drugs.com headline'}])
        held = dict(CGT, BLA125864={'d': '2026-12-21', 'n': 'Zenddmya', 'g': 'anitocabtagene autoleucel'})
        self.assertEqual(self.gap([ZENDDMYA], held), [])

    def test_fdas_own_notice_alone_is_enough_and_counts_once(self):
        t = 'FDA grants accelerated approval to anitocabtagene autoleucel for relapsed or refractory multiple myeloma'
        notice = {'title': t, 'date': '2026-12-21', 'source': 'FDA', 'names': ann.extract_names(t, {})}
        self.assertEqual([(m['name'], m['via']) for m in self.gap([notice])], [('anitocabtagene', 'FDA')])
        both = self.gap([ZENDDMYA, notice])
        self.assertEqual([(m['name'], m['date']) for m in both], [('Zenddmya (anitocabtagene autoleucel)', '2026-12-21')])

    def test_a_new_brand_of_a_substance_we_hold_is_a_gap(self):
        t = 'FDA Approves Itvisma (onasemnogene abeparvovec-brve) for Spinal Muscular Atrophy'
        self.assertEqual(len(self.gap([{'title': t, 'date': '2026-11-24', 'source': 'Drugs.com', 'names': ann.extract_names(t, {})}])), 1)

    def test_no_false_alarm(self):
        for t in ('FDA Approves Carvykti (ciltacabtagene autoleucel) for Earlier Lines of Multiple Myeloma',
                  'FDA Approves Velexbru (tirabrutinib) for Primary CNS Lymphoma',
                  'FDA Approves Lohypto (lorundrostat) for Adults with Hypertension',
                  'FDA approves teclistamab for multiple myeloma after CAR T-cell therapy',
                  'FDA Approves First Plasmid DNA-based Immunotherapy for Adults with Recurrent Respiratory Papillomatosis'):  # Voceryq, held
            self.assertEqual(self.gap([{'title': t, 'date': '2026-10-31', 'source': 'FDA', 'names': ann.extract_names(t, {})}]), [], t)

    def test_unnamed_gene_therapy_headline_is_a_gap(self):
        got = self.gap([{'title': 'FDA Approves First Gene Therapy for Sanfilippo Syndrome Type A', 'date': '2026-09-17', 'source': 'FDA', 'names': []}])
        self.assertTrue(got[0]['unnamed'])

    def test_a_gap_stays_after_its_headline_left_the_feed(self):
        before = self.gap([ZENDDMYA])
        self.assertEqual(self.gap([], before=before, checked='2026-12-21'), before)
        self.assertEqual(self.gap([], before=before, checked='2026-12-28'), [])     # page compared by hand since
        held = dict(CGT, BLA125864={'d': '2026-12-21', 'n': 'Zenddmya', 'g': 'anitocabtagene autoleucel'})
        self.assertEqual(self.gap([], held, before=before), [])

    def test_the_gap_reaches_the_alert_job(self):
        with tempfile.TemporaryDirectory() as d:
            for name, doc in (('cgt-products.json', CGT), ('announcements.json', {'generated': '2026-12-23', 'items': [ZENDDMYA]})):
                with open(os.path.join(d, name), 'w', encoding='utf-8') as f:
                    json.dump(doc, f)
            out, prev = os.path.join(d, 'out'), os.path.join(d, 'prev.json')
            with open(prev, 'w', encoding='utf-8') as f:
                f.write('{}')
            subprocess.run([sys.executable, os.path.join(fresh.HERE, 'source-freshness.py'), '--frontend', d, '--previous', prev,
                            '--today', '2026-12-23', '--no-fail'], env=dict(os.environ, GITHUB_OUTPUT=out), check=True, capture_output=True)
            with open(out, encoding='utf-8') as f:
                gaps = [x for x in f.read().splitlines() if x.startswith('gaps=')][0]
            self.assertIn('not in the CBER snapshot: Zenddmya (anitocabtagene autoleucel)', gaps)


class AnnouncementNameTests(unittest.TestCase):
    def test_uncertain_name_stays_empty(self):
        # 17.12.2026: Glemway's FDA headline was tagged Erzofri through "maintenance"
        fda = {'title': 'FDA Approves Fixed-Dose Therapy for Weight Reduction and Long-Term Maintenance', 'date': '2026-12-17', 'source': 'FDA', 'names': []}
        erz = {'title': 'Luye Pharma Announces U.S. FDA Approval of sNDA for Erzofri (paliperidone palmitate), Expanding Maintenance Dosing Options for Adults with Schizophrenia',
               'date': '2026-12-16', 'source': 'Drugs.com', 'names': ['erzofri', 'paliperidone']}
        ann.name_unnamed([fda, erz])
        self.assertEqual((fda['names'], 'nameLabel' in fda), ([], False))
        glem = {'title': 'FDA Approves Glemway (semaglutide and cagrilintide) Dual GLP-1 and Amylin Peptide Combination Treatment for Weight Loss',
                'date': '2026-12-17', 'source': 'Drugs.com', 'names': ['cagrilintide', 'glemway', 'semaglutide']}
        ann.name_unnamed([fda, erz, glem])
        self.assertEqual(fda['names'], [])

    def test_glemway_is_named_from_fdas_own_page(self):
        fda = {'title': 'FDA Approves New Fixed-Dose Combination Therapy for Weight Reduction and Long-Term Maintenance', 'date': '2026-12-17', 'source': 'FDA', 'names': []}
        ann.name_unnamed([fda])
        self.assertEqual((fda['nameLabel'], fda['namesFrom']), ('Glemway (semaglutide and cagrilintide)', 'FDA page'))

    def test_one_rare_disease_word_is_enough(self):
        fda = {'title': 'FDA Approves First Treatment for Severe Sjögren’s Disease, a Chronic Autoimmune Condition', 'date': '2026-12-15', 'source': 'FDA', 'names': []}
        news = {'title': "FDA Approves Khondaya (ianalumab-bdux) for the Treatment of Sjögren's Disease", 'date': '2026-12-15', 'source': 'Drugs.com', 'names': ['ianalumab', 'khondaya']}
        ann.name_unnamed([fda, news])
        self.assertEqual(fda['nameLabel'], 'Khondaya (ianalumab-bdux)')

    def test_no_name_is_borrowed_from_another_event(self):
        far = dict(PDCD, names=[])
        items = [far, dict(KINDOSYS, date='2026-12-20')]                         # too far apart
        ann.name_unnamed(items)
        self.assertEqual(far['names'], [])
        glp = {'title': 'FDA Approves New Oral Treatment for Type 2 Diabetes Mellitus', 'date': '2026-12-11', 'source': 'FDA', 'names': []}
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

    def test_last_years_list_is_still_counted_after_the_year_change(self):
        def status(rows_2026):
            s = fresh.Source('fda_novel_roster', 'Novel', '')
            m = {'fda_novel_roster': {'checked': '2027-01-09', 'year': '2027', 'count': 1, 'earlier': {'2026': 2}}}
            fresh.check_manual_years(s, m, {'2027': [{}], '2026': [{}] * rows_2026})
            return s.status
        self.assertEqual((status(2), status(1)), ('OK', 'STALE'))


if __name__ == '__main__':
    unittest.main()
