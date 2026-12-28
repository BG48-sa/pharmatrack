"""Whose label is it? — smpc/eu_registration.py, the label queue and gate G9.

Aumseqa (28.12.2026): revoked as EU/1/25/2006, authorised again as EU/1/26/2093;
EMA still served the revoked product's PDF and it was marked LABEL_VERIFIED.
No network.
"""
import json
import os
import sys
import tempfile
import unittest

from _helpers import SCRIPTS_DIR, run_script, script_path

sys.path.insert(0, os.path.join(SCRIPTS_DIR, 'smpc'))
import eu_registration as reg  # noqa: E402

FIX = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures', 'smpc', 'registration-cases.json')
EPAR = 'https://www.ema.europa.eu/en/medicines/human/EPAR/'
PDF = 'https://www.ema.europa.eu/en/documents/product-information/aumseqa-epar-product-information_en.pdf'
NEW = {'n': 'Aumseqa', 'inn': 'aumolertinib', 'num': 'EMEA/H/C/007167', 'eu': 'EU/1/26/2093', 'd': '2026-12-21', 'url': EPAR + 'aumseqa', 'ind': 'x', 'indSrc': 'smpc'}
OLD = {'n': 'Aumseqa', 'inn': 'aumolertinib', 'num': 'EMEA/H/C/006069', 'eu': 'EU/1/25/2006', 'd': '2026-02-12', 'e': '2026-09-25', 'st': 'Revoked', 'url': EPAR + 'aumseqa-0'}


def extract(**kw):
    secs = {k: {'title': k, 'text': f'Text of section {k}, long enough to be a label.'} for k in ('4.1', '4.2', '4.3', '4.4', '4.8')}
    return {'slug': 'aumseqa', 'brand': 'Aumseqa', 'url': PDF, 'retrieved': '2026-12-24', 'sourceSha': 'f' * 64, 'sections': secs, **kw}


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f)


class JudgeTests(unittest.TestCase):
    def test_shared_cases(self):
        with open(FIX, encoding='utf-8') as f:
            cases = json.load(f)['cases']
        for c in cases:
            with self.subTest(c['name']):
                doc = {**c['doc'], 'sections': {'4.1': {'text': c['text']}}}
                self.assertEqual(reg.judge(c['med'], doc, c['numbers'], c['reissued'])[0], c['state'])

    def test_ledger_number_counts_only_for_the_text_it_was_read_from(self):
        e = {'eu': ['EU/1/26/2093'], 'sha': 'a'}
        self.assertEqual(reg.recorded_numbers({}, e, 'a'), ['EU/1/26/2093'])
        self.assertIsNone(reg.recorded_numbers({}, e, 'b'))
        self.assertEqual(reg.recorded_numbers({'euNumbers': ['EU/1/25/2006']}, e, 'a'), ['EU/1/25/2006'])


def register_page(num, status, *procedures):
    rows = [{'type': t, 'ema_number': n, 'closed': c, 'decision': {'number': no, 'date': d}} for t, n, c, no, d in
            (('Centralised - Authorisation', num, '2022-08-26', '(2022) 1', '2022-08-24'), *procedures)]
    return ('var dataSet_product_information = ' + json.dumps([{'type': 'name', 'value': 'X', 'meta': {'status_name': status}}])
            + ';\n var dataSet_proc = ' + json.dumps(rows) + ';\n')


class EndedTests(unittest.TestCase):
    """EMA's table says authorised, the Union Register says ended (Roctavian, 28.12.2026)."""
    WITHDRAWAL = ('Centralised - Withdrawal', None, '2026-05-05', '(2026) 3038', '2026-04-30')
    MED = {'n': 'Roctavian', 'num': 'EMEA/H/C/005830', 'eu': 'EU/1/22/1668', 'd': '2022-08-24'}
    ACT, NACT = [{'eu': 'EU/1/20/1519', 'name': 'Other'}], [{'eu': 'EU/1/22/1668', 'name': 'Roctavian'}]
    RW = {'st': 'Withdrawn', 'd': '2026-04-30', 'dec': 'C(2026) 3038', 'id': 1668}

    def flag(self, med, page='', active=ACT, inactive=NACT, previous=None):
        m, self.fetched = dict(med), []
        n, open_ = reg.flag_ended([m], active, inactive, previous or {}, lambda s: self.fetched.append(s) or page)
        return m.get('rw'), open_

    def test_withdrawn_with_the_decision_and_no_second_download(self):
        page = register_page('EMEA/H/C/5830', 'WITHDRAWN', self.WITHDRAWAL)
        self.assertEqual(self.flag(self.MED, page), (self.RW, []))
        self.assertEqual(self.flag(self.MED, '', previous={self.MED['num']: self.RW})[0], self.RW)
        self.assertEqual(self.fetched, [])

    def test_expired_without_a_decision(self):
        page = register_page('EMEA/H/C/005830', 'EXPIRED', ('Centralised - Withdrawal (sunset clause)', None, '2019-04-13', None, None))
        self.assertEqual(self.flag(self.MED, page)[0], {'st': 'Expired', 'd': '2019-04-13', 'id': 1668})

    def test_never_without_proof(self):
        for name, page in (('no page', ''), ('active', register_page('EMEA/H/C/005830', 'ACTIVE', self.WITHDRAWAL)),
                           ('another medicine', register_page('EMEA/H/C/006000', 'WITHDRAWN', self.WITHDRAWAL)),
                           ('no end recorded', register_page('EMEA/H/C/005830', 'WITHDRAWN'))):
            with self.subTest(name):
                self.assertEqual(self.flag(self.MED, page), (None, ['Roctavian']))

    def test_active_again_drops_the_note_an_outage_keeps_it(self):
        prev = {self.MED['num']: self.RW}
        self.assertIsNone(self.flag(self.MED, active=self.NACT, inactive=self.ACT, previous=prev)[0])
        self.assertEqual(self.flag(self.MED, active=[], inactive=[], previous=prev)[0], self.RW)

    def test_unnumbered_namesake_is_decided_by_the_product_number(self):
        med = {k: v for k, v in self.MED.items() if k != 'eu'}
        self.assertEqual(self.flag(med, register_page('EMEA/H/C/005830', 'WITHDRAWN', self.WITHDRAWAL))[0], self.RW)
        self.assertEqual(self.flag(med, register_page('EMEA/H/C/006000', 'WITHDRAWN', self.WITHDRAWAL)), (None, []))

    def test_many_at_once_are_a_fault(self):
        meds = [{'n': f'M{i}', 'num': f'N{i}', 'eu': f'EU/1/20/{1000 + i}'} for i in range(reg.ENDED_MAX + 1)]
        n, _ = reg.flag_ended(meds, [], [], {m['num']: self.RW for m in meds}, None)
        self.assertEqual((n, [m for m in meds if m.get('rw')]), (0, []))


class AssignTests(unittest.TestCase):
    def assign(self, authorised, gone=(), active=(), inactive=(), decisions=None, previous=None):
        rows = lambda x: [{'eu': e, 'name': n} for e, n in x]  # noqa: E731
        auth, ended = [dict(m) for m in authorised], [dict(g) for g in gone]
        reg.assign(auth, ended, rows(active), rows(inactive), decisions or {}, previous or {})
        return [m.get('eu') for m in auth], [g.get('eu') for g in ended]

    def test_reauthorised_medicine_and_its_revoked_predecessor_stay_apart(self):
        got = self.assign([NEW], [OLD], [('EU/1/26/2093', 'Aumseqa')], [('EU/1/25/2006', 'Aumseqa')])
        self.assertEqual(got, (['EU/1/26/2093'], ['EU/1/25/2006']))
        # register lists of the day before the decision: never the revoked number
        got = self.assign([NEW], [OLD], [], [('EU/1/25/2006', 'Aumseqa')], previous={'EMEA/H/C/006069': 'EU/1/25/2006'})
        self.assertEqual(got[0], [None])

    def test_names(self):
        m = lambda n, num='EMEA/H/C/1': {'n': n, 'num': num, 'd': '2020-01-01'}  # noqa: E731
        self.assertEqual(self.assign([m('Vantobra (previously Tobramycin PARI)')], active=[('EU/1/18/1350', 'Tobramycin PARI')])[0], ['EU/1/18/1350'])
        self.assertEqual(self.assign([m('Briviact (in Italy: Nubriveo)')], active=[('EU/1/15/1073', 'Briviact')])[0], ['EU/1/15/1073'])
        self.assertEqual(self.assign([m('Twin')], active=[('EU/1/10/1001', 'Twin'), ('EU/1/11/1002', 'Twin')])[0], [None], 'ambiguous')
        self.assertEqual(self.assign([m('A (previously B)', 'X'), m('B', 'Y')], active=[('EU/1/10/1001', 'B')])[0], [None, None], 'claimed twice')
        self.assertEqual(self.assign([m('New name', 'N')], active=[('EU/1/11/1002', 'New name')], previous={'N': 'EU/1/10/1001'})[0], ['EU/1/10/1001'], 'a known number stays')
        self.assertEqual(self.assign([m('Twin', 'N')], active=[('EU/1/10/1001', 'Twin'), ('EU/1/11/1002', 'Twin')], decisions={'N': {'id': '1002'}})[0], ['EU/1/11/1002'], 'by product number')

    def test_outage_page_gives_no_records(self):
        with tempfile.TemporaryDirectory() as t:
            p = os.path.join(t, 'x.htm')
            with open(p, 'w', encoding='utf-8') as f:
                f.write('<html>Server temporarily unavailable</html>')
            self.assertEqual(reg.load_list(p), [])
            self.assertEqual(reg.load_list(p + '.missing'), [])


class QueueAndGateTests(unittest.TestCase):
    """One small frontend/ folder, run through the real scripts."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.fe = os.path.join(self.tmp.name, 'fe')
        self.pub = os.path.join(self.tmp.name, 'pub')
        write(os.path.join(self.fe, 'ema-medicines.json'), {'generated': '2026-12-28', 'authorised': [NEW], 'pipeline': [], 'gone': [OLD]})
        write(os.path.join(self.fe, 'smpc-index.json'), {'drugs': {}})
        for f in ('us-recent.json', 'novel-approvals.json', 'cgt-products.json'):
            write(os.path.join(self.fe, f), {})

    def store(self, doc):
        write(os.path.join(self.fe, 'smpc-data', 'aumseqa.json'), doc)

    def queue(self, previous=None, *args):
        path = os.path.join(self.fe, 'pending-labels.json')
        if previous:
            write(path, previous)
        run_script(script_path('label-reconciliation.py'), '--frontend', self.fe, '--json', path, '--today', '2026-12-28', *args)
        with open(path, encoding='utf-8') as f:
            return json.load(f)

    VERIFIED = {'entries': [{'id': 'EMA:EMEA/H/C/007167', 'drug': 'Aumseqa', 'jurisdiction': 'EMA', 'emaNumber': 'EMEA/H/C/007167', 'status': 'LABEL_VERIFIED',
                             'statusSince': '2026-12-24', 'label': {'url': PDF, 'sha256': 'a' * 64, 'retrieved': '2026-12-24'}, 'history': []}]}

    def gates(self, published_queue=None):
        write(os.path.join(self.pub, 'smpc', 'aumseqa.json'), extract())
        write(os.path.join(self.pub, 'ema-medicines.json'), {'authorised': [NEW], 'gone': [OLD]})
        write(os.path.join(self.pub, 'pending-labels.json'), published_queue or self.VERIFIED)
        rep = os.path.join(self.tmp.name, 'report.json')
        run_script(script_path('validate-release.py'), '--candidate', self.fe, '--published', self.pub, '--report', rep, '--today', '2026-12-28', check=False)
        with open(rep, encoding='utf-8') as f:
            return {g['name']: g for g in json.load(f)['gates'] if g['id'] in ('G5', 'G8', 'G9')}

    IDENTITY = 'EU labels: none belongs to another authorisation'

    def test_wrong_number_is_never_verified_and_fails_the_gate_despite_hash_and_fresh_date(self):
        self.store(extract(euNumbers=['EU/1/25/2006'], sourceModified='2026-12-23T00:00:00Z'))
        e = self.queue()['entries'][0]
        self.assertEqual(e['status'], 'AWAITING_SMPC')
        self.assertIn('EU/1/25/2006', e['note'])
        g = self.gates()[self.IDENTITY]
        self.assertEqual(g['status'], 'FAIL')
        self.assertIn('EU/1/25/2006', g['detail'])

    def test_wrong_verification_is_retracted_on_the_record_then_verified_with_the_right_document(self):
        self.store(extract(euNumbers=['EU/1/25/2006']))
        q = self.queue(self.VERIFIED)
        e = q['entries'][0]
        self.assertEqual(e['status'], 'AWAITING_SMPC')
        self.assertNotIn('label', e)
        self.assertEqual((e['retraction']['url'], e['retraction']['sha256'], e['retraction']['verifiedSince']), (PDF, 'a' * 64, '2026-12-24'))
        g = self.gates()
        self.assertEqual({g[n]['status'] for n in g if n.startswith('label queue')}, {'pass'}, 'G8 accepts the audited EU retraction')
        self.store(extract(euNumbers=['EU/1/26/2093'], url='https://ec.europa.eu/annex.pdf', annexDate='2026-12-21'))
        e = self.queue(q)['entries'][0]
        self.assertEqual((e['status'], e['label']['euNumber']), ('LABEL_VERIFIED', 'EU/1/26/2093'))
        self.assertIn('Commission decision annex', e['label']['source'])
        self.assertIn('retraction', e)
        self.assertEqual(self.gates()[self.IDENTITY]['status'], 'pass')

    def test_document_replaced_before_the_queue_ran_still_leaves_the_audit_record(self):
        self.store(extract(euNumbers=['EU/1/26/2093'], url='https://ec.europa.eu/annex.pdf', annexDate='2026-12-21'))
        write(os.path.join(self.fe, 'smpc-index.json'), {'drugs': {}, 'rejected': {'aumseqa': {'why': 'section 8 names EU/1/25/2006', 'url': PDF, 'storedWithdrawn': True}}})
        q = self.queue(self.VERIFIED)
        e = q['entries'][0]
        self.assertEqual([h['status'] for h in e['history']], ['AWAITING_SMPC', 'LABEL_VERIFIED'])
        self.assertIn('EU/1/25/2006', e['retraction']['reason'])
        self.assertEqual(len(self.queue(q)['entries'][0]['history']), 2, 'only once')

    def test_a_document_listed_before_the_authorisation_is_not_its_label(self):
        ema = {'generated': '2026-12-28', 'authorised': [{k: v for k, v in NEW.items() if k != 'indSrc'}], 'pipeline': [], 'gone': [OLD]}
        write(os.path.join(self.fe, 'ema-medicines.json'), ema)
        rows = [{'type': 'product-information', 'last_updated_date': '2026-10-05T13:04:00Z', 'document_url': PDF.replace('aumseqa', s)} for s in ['aumseqa'] + [f'm{i}' for i in range(1000)]]
        feed = os.path.join(self.tmp.name, 'feed.json')
        write(feed, rows)
        e = self.queue(None, '--ema-feed', feed)['entries'][0]
        self.assertEqual(e['status'], 'AWAITING_SMPC')
        self.assertIn('older than the authorisation', e['note'])
        rows[0]['last_updated_date'] = '2026-12-23T10:00:00Z'
        write(feed, rows)
        self.assertEqual(self.queue(None, '--ema-feed', feed)['entries'][0]['status'], 'LABEL_AVAILABLE')

    def test_uncheckable_label_is_counted_not_failed_and_a_named_withdrawal_is_explained(self):
        self.store(extract(emaUpdated='2026-12-23T00:00:00Z'))
        g = self.gates()[self.IDENTITY]
        self.assertEqual(g['status'], 'pass')
        self.assertIn('1 could not be checked', g['detail'])
        os.unlink(os.path.join(self.fe, 'smpc-data', 'aumseqa.json'))
        write(os.path.join(self.fe, 'smpc-index.json'), {'drugs': {}, 'rejected': {'aumseqa': {'why': 'x'}}})
        self.assertIn("another authorisation's document 1: aumseqa", self.gates()['smpc files vanished']['detail'])

    def withdraw(self, today='2026-12-28'):
        out = run_script(script_path('smpc/withdraw-wrong-labels.py'), '--frontend', self.fe, '--today', today).stdout
        with open(os.path.join(self.fe, 'smpc-index.json'), encoding='utf-8') as f:
            return out, json.load(f)

    def test_withdrawal_frees_the_release_and_the_replacement_is_verified(self):
        self.store(extract(euNumbers=['EU/1/25/2006']))
        write(os.path.join(self.fe, 'smpc-index.json'), {'drugs': {'aumseqa': {}, 'other': {}}, 'count': 2})
        self.assertEqual(self.gates()[self.IDENTITY]['status'], 'FAIL')
        out, idx = self.withdraw()
        self.assertIn('::warning::', out)
        self.assertFalse(os.path.exists(os.path.join(self.fe, 'smpc-data', 'aumseqa.json')))
        self.assertEqual((idx['count'], list(idx['drugs'])), (1, ['other']))
        r = idx['rejected']['aumseqa']
        self.assertEqual((r['state'], r['url'], r['since'], r['storedWithdrawn']), ('mismatch', PDF, '2026-12-28', True))
        ema = {'generated': '2026-12-28', 'authorised': [{k: v for k, v in NEW.items() if k != 'indSrc'}], 'pipeline': [], 'gone': [OLD]}
        write(os.path.join(self.fe, 'ema-medicines.json'), ema)       # what build-ema-data.py makes of a refused label
        q = self.queue(self.VERIFIED)
        self.assertEqual(q['entries'][0]['status'], 'AWAITING_SMPC')
        self.assertIn('EU/1/25/2006', q['entries'][0]['retraction']['reason'])
        self.assertEqual({n: g['detail'] for n, g in self.gates().items() if g['status'] == 'FAIL' and (g['id'] in ('G5', 'G8') or n == self.IDENTITY)}, {})
        self.withdraw('2026-12-29')
        self.assertEqual(len(self.queue(q)['entries'][0]['history']), len(q['entries'][0]['history']), 'a second day changes nothing')
        self.store(extract(euNumbers=['EU/1/26/2093'], url='https://ec.europa.eu/annex.pdf', annexDate='2026-12-21'))
        write(os.path.join(self.fe, 'ema-medicines.json'), {**ema, 'authorised': [NEW]})
        self.assertEqual(self.queue(q)['entries'][0]['status'], 'LABEL_VERIFIED')

    def test_withdrawal_retracts_even_when_the_queue_recorded_another_address(self):
        self.store(extract(euNumbers=['EU/1/25/2006'], url=PDF + '?v=2'))
        self.withdraw()
        write(os.path.join(self.fe, 'ema-medicines.json'), {'authorised': [{**NEW, 'indSrc': 'opinion'}], 'pipeline': [], 'gone': [OLD]})
        self.assertEqual(self.queue(self.VERIFIED)['entries'][0]['status'], 'AWAITING_SMPC')

    def many(self, n, wrong=True):
        meds = [{**NEW, 'n': f'M{i}', 'num': f'EMEA/H/C/{i}', 'eu': f'EU/1/20/{1000 + i}', 'url': EPAR + f'm{i}'} for i in range(n)]
        write(os.path.join(self.fe, 'ema-medicines.json'), {'authorised': meds, 'pipeline': [], 'gone': []})
        for i in range(n):
            write(os.path.join(self.fe, 'smpc-data', f'm{i}.json'), extract(euNumbers=['EU/1/25/2006'] if wrong else [f'EU/1/20/{1000 + i}']))
        return lambda: len(os.listdir(os.path.join(self.fe, 'smpc-data')))

    def test_many_at_once_are_our_own_fault_nothing_is_withdrawn_and_the_gate_stops(self):
        left = self.many(6)
        out, idx = self.withdraw()
        self.assertIn('::error::', out)
        self.assertEqual((left(), idx.get('rejected')), (6, None))
        self.assertEqual(self.gates()[self.IDENTITY]['status'], 'FAIL')
        left = self.many(5)
        os.unlink(os.path.join(self.fe, 'smpc-data', 'm5.json'))
        recent = {'gone': {'storedWithdrawn': True, 'since': '2026-12-27'}}
        write(os.path.join(self.fe, 'smpc-index.json'), {'drugs': {}, 'rejected': recent})
        self.withdraw()
        self.assertEqual(left(), 5, 'a sixth within a week')
        self.withdraw('2027-01-10')
        self.assertEqual(left(), 0, 'an old case does not count')

    COVERAGE = 'EU registration numbers: coverage has not collapsed'

    def test_fewer_checkable_labels_are_no_reason_to_stop_a_collapse_is(self):
        self.many(100, wrong=False)
        with open(os.path.join(self.fe, 'ema-medicines.json'), encoding='utf-8') as f:
            ema = json.load(f)
        for i in range(100):
            write(os.path.join(self.pub, 'smpc', f'm{i}.json'), extract(euNumbers=[f'EU/1/20/{1000 + i}']))
        for unread, status in ((40, 'pass'), (60, 'FAIL')):
            for i in range(unread):
                write(os.path.join(self.fe, 'smpc-data', f'm{i}.json'), extract(emaUpdated='2026-12-24T00:00:00Z'))
            rep = os.path.join(self.tmp.name, 'r.json')
            write(os.path.join(self.pub, 'ema-medicines.json'), ema)
            out = run_script(script_path('validate-release.py'), '--candidate', self.fe, '--published', self.pub, '--report', rep, '--today', '2026-12-28', check=False).stdout
            with open(rep, encoding='utf-8') as f:
                got = {g['name']: g['status'] for g in json.load(f)['gates']}
            self.assertEqual((got[self.COVERAGE], got[self.IDENTITY]), (status, 'pass'))
            self.assertIn('::warning::EU label identity', out)


class ScrambledTests(unittest.TestCase):
    GATE = 'no scrambled passage in any label text'
    KEPT = 'smpc required sections kept (4.1/4.2/4.3/4.4/4.8)'
    setUp = QueueAndGateTests.setUp
    DRIFT = 'smpc no parser drift (same source, different sections)'

    def corpus(self, n, bad):
        for where, scrambled in ((os.path.join(self.fe, 'smpc-data'), bad), (os.path.join(self.pub, 'smpc'), bad)):
            for i in range(n):
                doc = extract(sourceSha=f'{i:064d}')
                if i < scrambled:
                    doc['sections']['4.2']['text'] = 'or 0.24 PJ\x12NJ\x03RI\x03ERG\\'
                write(os.path.join(where, f'm{i}.json'), doc)
        write(os.path.join(self.pub, 'ema-medicines.json'), {'authorised': [NEW], 'gone': [OLD]})

    def check(self):
        rep = os.path.join(self.tmp.name, 'r.json')
        run_script(script_path('validate-release.py'), '--candidate', self.fe, '--published', self.pub, '--report', rep, '--today', '2026-12-28', check=False)
        with open(rep, encoding='utf-8') as f:
            got = {g['name']: g for g in json.load(f)['gates']}
        return [got[k]['status'] for k in (self.GATE, self.KEPT, self.DRIFT)], got

    def withhold(self):
        return run_script(script_path('smpc/withhold-scrambled.py'), '--frontend', self.fe).stdout

    def test_shared_cases(self):
        from scrambled import clean_sections, scrambled_sections
        with open(os.path.join(os.path.dirname(FIX), 'scrambled-cases.json'), encoding='utf-8') as f:
            for c in json.load(f)['cases']:
                with self.subTest(c['name']):
                    self.assertEqual(scrambled_sections(c['sections']), c['scrambled'])
                    if c.get('clean'):
                        self.assertEqual(clean_sections(c['sections'])['4.2']['text'], c['clean'])

    def test_a_stray_character_blanks_nothing_and_stops_nothing(self):
        self.corpus(2, 0)
        d = extract(sourceSha='0' * 64)
        text = d['sections']['4.2']['text']
        d['sections']['4.2']['text'] = 'The patient\x92s dose.\x03' + text
        write(os.path.join(self.fe, 'uspi-data', 'tecvayli.json'), d)
        self.assertEqual(self.check()[0][0], 'pass')
        self.withhold()
        with open(os.path.join(self.fe, 'uspi-data', 'tecvayli.json'), encoding='utf-8') as f:
            self.assertEqual(json.load(f)['sections']['4.2']['text'], 'The patient\u2019s dose. ' + text)

    def test_a_scrambled_label_fails_the_gate_withholding_frees_the_release(self):
        self.corpus(8, 5)
        self.assertEqual(self.check()[0], ['FAIL', 'pass', 'pass'])
        self.assertIn('::warning::', self.withhold())
        status, got = self.check()
        self.assertEqual(status, ['pass', 'pass', 'pass'])
        self.assertIn('withheld as scrambled in the source (limit 5 labels) 5: m0 4.2', got[self.KEPT]['detail'])
        with open(os.path.join(self.fe, 'smpc-data', 'm0.json'), encoding='utf-8') as f:
            secs = json.load(f)['sections']
        self.assertEqual((secs['4.2']['text'], secs['4.2']['missing']), ('', True))
        self.assertIn('unreadable', secs['4.2']['withheld'])
        self.assertTrue(secs['4.1']['text'])
        self.assertIn('no scrambled passage', self.withhold())

    def test_many_at_once_stop_the_release(self):
        self.corpus(8, 6)
        self.assertIn('::error::', self.withhold())
        self.assertEqual(self.check()[0][0], 'FAIL')
        from scrambled import withhold                       # withheld by another route: still too many
        for i in range(6):
            p = os.path.join(self.fe, 'smpc-data', f'm{i}.json')
            with open(p, encoding='utf-8') as f:
                d = json.load(f)
            write(p, {**d, 'sections': withhold(d['sections'], ['4.2'])})
        self.assertEqual(self.check()[0][:2], ['pass', 'FAIL'])

    def test_a_section_lost_without_that_reason_still_fails(self):
        self.corpus(3, 0)
        d = extract(sourceSha='0' * 64)
        d['sections']['4.2'] = {'text': '', 'missing': True}
        write(os.path.join(self.fe, 'smpc-data', 'm0.json'), d)
        self.assertEqual(self.check()[0], ['pass', 'FAIL', 'FAIL'])


if __name__ == '__main__':
    unittest.main()
