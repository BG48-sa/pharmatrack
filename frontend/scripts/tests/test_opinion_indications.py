"""build-opinion-indications.py — wording and date of a CHMP opinion from EMA's medicine page."""
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _helpers import load_script  # noqa: E402

op = load_script('build-opinion-indications.py')

PAGE = """<html><head><meta name="description" content="The full indication is: CUT OFF he" /></head><body>
<p>On 10 December 2026, the Committee for Medicinal Products for Human Use (CHMP) adopted a positive opinion, recommending …</p>
<p>The full indication is:</p>{ind}
<p>Detailed recommendations for the use of this product will be described in the summary of product characteristics (SmPC).</p></body></html>"""


class ParsePageTests(unittest.TestCase):
    def test_wording_comes_from_the_body_with_every_qualifier(self):
        p = op.parse_page(PAGE.replace('{ind}', '<p>Beta&nbsp;is indicated in adults:</p><ul><li>after a BTK inhibitor</li><li>BMI &ge; 30 kg/m<sup>2</sup></li></ul>'))
        self.assertEqual(p, {'date': '2026-12-10', 'outcome': 'positive',
                             'ind': 'Beta is indicated in adults: • after a BTK inhibitor • BMI ≥ 30 kg/m2'})

    def test_stray_windows_1252_and_control_characters_are_cleaned(self):
        p = op.parse_page(PAGE.replace('{ind}', '<p>Beta is indicated in the patient\x92s home for ages 6\x9617\x03years.</p>'))
        self.assertIn('the patient\u2019s home for ages 6\u201317 years.', p['ind'])

    def test_several_strengths_keep_their_own_heading(self):
        p = op.parse_page(PAGE.replace('The full indication is:', 'The full indication for Fonda 2.5 mg is: Prevention of VTE in adults. The full indication for Fonda 5 mg is:')
                          .replace('{ind}', '<p>Treatment of DVT.</p>'))
        self.assertTrue(p['ind'].startswith('The full indication for Fonda 2.5 mg is: Prevention'))
        self.assertIn('Fonda 5 mg is: Treatment of DVT.', p['ind'])

    def test_unknown_layout_is_not_guessed(self):
        self.assertIsNone(op.parse_page(PAGE.replace('{ind}', '<p>Something is indicated for something.</p>').replace('Detailed recommendations', 'New text'))['ind'])
        self.assertEqual(op.parse_page('<html><body>Page not found</body></html>'), {'date': None, 'outcome': None, 'ind': None})


class RunTests(unittest.TestCase):
    def run_main(self, rows, store, fetch):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, 'o.json')
            with open(out, 'w') as f:
                json.dump(store, f)
            with mock.patch.object(op, 'opinion_rows', lambda _: rows), mock.patch.object(op, 'fetch', fetch), \
                    mock.patch.object(op, 'PAUSE_S', 0), mock.patch.object(sys, 'argv', ['x', 'table', out]), mock.patch('builtins.print'):
                op.main()
            with open(out) as f:
                return json.load(f)

    def test_only_new_opinions_are_fetched_and_a_refusal_stops_the_run(self):
        rows = [{'num': n, 'name': n, 'url': n, 'date': '2026-12-10'} for n in ('have', 'new', 'refused', 'after')]
        asked = []

        def fetch(url):
            asked.append(url)
            if url == 'refused':
                raise urllib.error.HTTPError(url, 429, 'Too Many Requests', {}, None)
            return PAGE.replace('{ind}', '<p>X is indicated for the treatment of adults.</p>')
        have = {'have': {'ind': 'kept', 'tableDate': '2026-12-10'}}
        out = self.run_main(rows, have, fetch)
        self.assertEqual(asked, ['new', 'refused'])
        self.assertEqual(sorted(out), ['have', 'new'])
        self.assertEqual(out['have']['ind'], 'kept')


if __name__ == '__main__':
    unittest.main()
