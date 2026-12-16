"""build-eu-extensions.py — new uses of authorised EU medicines before the label changes."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _helpers import load_script  # noqa: E402

ex = load_script('build-eu-extensions.py')

PAGE = """<html><head><meta content="The CHMP adopted a new indication as follows: from 28 days birth" /></head><body>
<p>On 10 December 2026, the CHMP adopted a positive opinion.</p>
<p>The CHMP adopted an extension to an existing indication as follows:<em>&nbsp;</em></p>
<p>Treatment of VTE in paediatric patients from <s>28 days</s>&nbsp;<strong>birth</strong> to less than 18&nbsp;years of age.</p>
<ul><li>oral loading</li><li class="x"><strong>oral bridging</strong></li></ul>
<p>For information, the full indications will be as follows:</p><p>Something else entirely.</p>
<p>Detailed recommendations for the use of this product will be described.</p><hr><p>New text in <strong>bold</strong>.</p>
<a>summary of positive opinion for Alpha (II-VR-0000327005)</a></body></html>"""


def feed(*rows):
    base = {'category': 'Human', 'post_authorisation_opinion_status': '', 'post_authorisation_opinion_date': '', 'withdrawal_of_application_date': ''}
    pad = [dict(base, category='Veterinary')] * 50
    return {'meta': {'timestamp': '2026-12-16T06:00:00Z'}, 'data': [dict(base, **r) for r in rows] + pad}


def opinion(name, num, date, key):
    return {'name_of_medicine': name, 'ema_product_number': num, 'post_authorisation_procedure_status': 'Opinion', 'post_authorisation_opinion_status': 'Positive',
            'post_authorisation_opinion_date': date, 'medicine_url': f'https://www.ema.europa.eu/en/medicines/human/variation/{key}'}


def decision(name, date, num):
    return json.dumps({'cat': 'ch', 'name': {'display': name}, 'decision': {'type': 'Centralised - 2-Monthly update', 'date': date, 'ema_num': num}})


class PageTests(unittest.TestCase):
    def test_new_and_removed_words_keep_their_marks(self):
        p = ex.parse_page(PAGE, 'opinion')
        self.assertEqual((p['proc'], p['change']), ('0000327005', 'extension to an existing indication'))
        self.assertEqual(p['text'][0], [['', 'Treatment of VTE in paediatric patients from '], ['o', '28 days '], ['n', 'birth'], ['', ' to less than 18 years of age.']])
        self.assertEqual(p['text'][2], [['', '• '], ['n', 'oral bridging']])
        self.assertEqual(len(p['text']), 3)                       # nothing of the "for information" part

    def test_unknown_layout_gives_no_wording(self):
        self.assertIsNone(ex.parse_page(PAGE.replace('Detailed recommendations', 'Advice').replace('For information', 'Also').replace('New text in', 'Fresh'), 'opinion')['text'])

    def test_withdrawn_application_says_what_was_asked(self):
        p = ex.parse_page('<body><h3><span>What change had the company applied for?</span></h3><p>The company applied to add X.</p>'
                          '<h3>How does it work?</h3><p>No.</p><a>Withdrawal letter (VR0000368537)</a></body>', 'withdrawn')
        self.assertEqual((p['proc'], p['text']), ('0000368537', [[['', 'The company applied to add X.']]]))


class StateTests(unittest.TestCase):
    def run_main(self, rows, register='', label=None, pages=None, old=None):
        with tempfile.TemporaryDirectory() as d:
            w = lambda n, v: open(os.path.join(d, n), 'w', encoding='utf-8').write(v if isinstance(v, str) else json.dumps(v))  # noqa: E731
            w('feed.json', feed(*rows))
            w('reg.htm', register)
            w('ema-medicines.json', {'authorised': [{'n': n, 'num': f'EMEA/H/C/00000{i}', 'url': f'https://x/EPAR/{n.lower()}'} for i, n in enumerate(('Alpha', 'Beta'), 1)]})
            os.mkdir(os.path.join(d, 'smpc-data'))
            if label:
                w('smpc-data/alpha.json', {'emaUpdated': label, 'retrieved': '2026-12-15'})
            if old:
                w('out.json', old)
            with mock.patch.object(ex, 'fetch', side_effect=lambda u: (pages or {}).get(u.split('/')[-1], '<body></body>')), mock.patch.object(ex, 'PAUSE_S', 0), \
                    mock.patch.dict(os.environ, {'EXTENSION_TODAY': '2026-12-16'}), mock.patch.object(sys, 'argv', ['x', d + '/feed.json', d + '/reg.htm', d + '/out.json']):
                ex.main()
            return {i['key']: i for i in json.load(open(d + '/out.json'))['items']}

    A = opinion('Alpha', 'EMEA/H/C/000001', '12/11/2026', 'alpha')

    def test_only_the_same_procedure_of_the_same_medicine_is_a_decision(self):
        other = decision('BETA', '2026-12-11', 'EMA/VR/0000327005') + ',\n' + decision('ALPHA', '2026-12-11', 'EMA/VR/0000999999')
        self.assertEqual(self.run_main([self.A], other, pages={'alpha': PAGE})['alpha']['state'], 'pending')
        got = self.run_main([self.A], decision('ALPHA', '2026-12-11', 'EMA/VR/0000334463, 0000327005'), pages={'alpha': PAGE})['alpha']
        self.assertEqual((got['state'], got['decided']), ('decided', '2026-12-11'))

    def test_decided_use_disappears_once_the_label_is_as_new(self):
        reg = decision('ALPHA', '2026-12-11', 'EMA/VR/0000327005')
        self.assertEqual(self.run_main([self.A], reg, '2026-12-04T10:00:00Z', {'alpha': PAGE})['alpha']['state'], 'decided')
        self.assertEqual(self.run_main([self.A], reg, '2026-12-14T10:00:00Z', {'alpha': PAGE})['alpha']['state'], 'done')

    def test_without_the_procedure_number_pending_needs_a_silent_register(self):
        self.assertEqual(self.run_main([self.A], decision('ALPHA', '2026-12-09', 'EMA/VR/0000000001'))['alpha']['state'], 'unknown')
        self.assertEqual(self.run_main([self.A], decision('BETA', '2026-12-09', 'EMA/VR/0000000001'))['alpha']['state'], 'pending')
        self.assertEqual(self.run_main([self.A], '')['alpha']['state'], 'unknown')         # no register, nothing claimed

    def test_a_decision_on_another_known_opinion_does_not_blur_this_one(self):
        later = opinion('Alpha', 'EMEA/H/C/000001', '10/12/2026', 'alpha-0')           # its page has no number yet
        got = self.run_main([self.A, later], decision('ALPHA', '2026-12-11', 'EMA/VR/0000327005'), pages={'alpha': PAGE})
        self.assertEqual((got['alpha']['state'], got['alpha-0']['state']), ('decided', 'pending'))

    def test_missing_register_keeps_the_last_known_state(self):
        old = {'items': [dict(key='alpha', date='2026-11-12', state='pending', proc='0000327005', text=[[['', 'x']]], read='2026-12-15', decided=None, change=None)]}
        self.assertEqual(self.run_main([self.A], '', old=old)['alpha']['state'], 'pending')

    def test_old_opinions_and_unknown_medicines_are_left_out(self):
        self.assertEqual(self.run_main([opinion('Alpha', 'EMEA/H/C/000001', '21/05/2026', 'a1'), opinion('Gamma', 'EMEA/H/C/000009', '10/12/2026', 'g')]), {})


if __name__ == '__main__':
    unittest.main()
