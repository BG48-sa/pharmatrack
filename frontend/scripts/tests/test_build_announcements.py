"""Fixture tests for build-announcements.py — offline, no feed is fetched.

Covered: Google News' publisher suffixes (old "- fda.gov", new "- U.S. Food and
Drug Administration (.gov)") and the <source url> element decide what counts as
an FDA press release (8.12.2026: the new suffix had silently dropped every FDA
item); drug names from a dictionary of names DrugRadar already knows (a brand
brings its INN); English words with an INN-like ending ("peptide") are never
drug names; the known-names dictionary is built from the snapshot files.
"""
import json
import os
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _helpers import load_script  # noqa: E402

ba = load_script('build-announcements.py')

KNOWN = {
    'ozempic': {'ozempic', 'semaglutide'},
    'semaglutide': {'semaglutide'},
    'gazyva': {'gazyva', 'obinutuzumab'},
    'obinutuzumab': {'obinutuzumab'},
}


def item(xml: str) -> ET.Element:
    return ET.fromstring(xml)


class FdaItemTests(unittest.TestCase):
    def test_new_publisher_suffix_is_fda(self):
        t = 'FDA approves giredestrant - U.S. Food and Drug Administration (.gov)'
        self.assertTrue(ba.is_fda_item(item(f'<item><title>{t}</title></item>'), t))
        self.assertEqual(ba.FDA_SUFFIX.sub('', t), 'FDA approves giredestrant')

    def test_old_publisher_suffix_is_fda(self):
        t = 'FDA Approves Drug X - fda.gov'
        self.assertTrue(ba.is_fda_item(item(f'<item><title>{t}</title></item>'), t))
        self.assertEqual(ba.FDA_SUFFIX.sub('', t), 'FDA Approves Drug X')

    def test_source_element_is_fda(self):
        t = 'FDA approves something'
        x = f'<item><title>{t}</title><source url="https://www.fda.gov">FDA</source></item>'
        self.assertTrue(ba.is_fda_item(item(x), t))

    def test_other_publisher_is_not_fda(self):
        t = 'FDA approves something - Reuters'
        x = f'<item><title>{t}</title><source url="https://www.reuters.com">Reuters</source></item>'
        self.assertFalse(ba.is_fda_item(item(x), t))


class NameTests(unittest.TestCase):
    def test_peptide_is_not_a_drug_name(self):
        t = ('Novo’s Ozempic Pill, the Only Oral GLP-1 Peptide for Adults with Type 2 '
             'Diabetes, Now FDA-Approved in a Higher 25 mg Dose')
        names = ba.extract_names(t, KNOWN)
        self.assertNotIn('peptide', names)
        self.assertIn('ozempic', names)
        self.assertIn('semaglutide', names)

    def test_known_brand_without_parentheses(self):
        t = 'FDA Approves Genentech’s Gazyva for Systemic Lupus Erythematosus'
        self.assertEqual(ba.extract_names(t, KNOWN), ['gazyva', 'obinutuzumab'])

    def test_parenthesis_heuristic_still_works_without_dictionary(self):
        t = 'FDA Approves Rasonque (daraxonrasib) for Pancreatic Cancer'
        self.assertEqual(ba.extract_names(t), ['daraxonrasib', 'rasonque'])

    def test_class_and_disease_words_are_never_names(self):
        t = 'FDA Approves Zenddmya (anitocabtagene autoleucel) CAR T-Cell Therapy for Multiple Myeloma'
        self.assertEqual(ba.extract_names(t), ['anitocabtagene', 'zenddmya'])
        self.assertNotIn('atrophy', ba.extract_names('FDA Approves Isembyld (apitegromab-mstn) for Spinal Muscular Atrophy (SMA)'))
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / 'ema-medicines.json').write_text(json.dumps({'authorised': [{'n': 'Arexvy', 'inn': 'respiratory syncytial virus vaccine'}]}))
            known = ba.known_names(Path(d))
        self.assertEqual(ba.extract_names('FDA Approves First Plasmid DNA-based Immunotherapy for Adults with Recurrent Respiratory Papillomatosis', known), [])

    def test_cber_statement_names_its_product(self):
        self.assertEqual(ba.extract_names('CBER Statement on FDA Approval of Zenddmya for Relapsed or Refractory Multiple Myeloma'), ['zenddmya'])

    def test_known_names_from_snapshots(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / 'uspi-index.json').write_text(json.dumps({'drugs': {
                'ozempic': {'brand': 'Ozempic', 'inn': 'semaglutide'}}}))
            (root / 'ema-medicines.json').write_text(json.dumps({'authorised': [
                {'n': 'Gazyvaro', 'inn': 'obinutuzumab'},
                {'n': 'Riociguat Accord', 'inn': 'riociguat'}]}))
            (root / 'novel-approvals.json').write_text(json.dumps({'2026': [
                {'brandName': 'Ekitna', 'genericName': 'bezuclastinib'}]}))
            k = ba.known_names(root)
            self.assertEqual(k['ozempic'], {'ozempic', 'semaglutide'})
            self.assertEqual(k['gazyvaro'], {'gazyvaro', 'obinutuzumab'})
            self.assertEqual(k['ekitna'], {'ekitna', 'bezuclastinib'})
            self.assertIn('riociguat', k)                  # INN alone
            self.assertNotIn('riociguat accord', k)        # multi-word brands never match a single word


if __name__ == '__main__':
    unittest.main()
