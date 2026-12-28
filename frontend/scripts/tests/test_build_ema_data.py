"""Fixture tests for build-ema-data.py — EMA report + EU Union Register parsing.

The script is a command-line tool that runs at import time, so it is copied
into a temporary folder (together with agephrases.py, which it imports) and
run there as a subprocess: that keeps its side files (.sources.json, the
eu-register-decisions.json cache) out of the real repo and keeps the test
independent of the real smpc-data/ folder.

Covered: the positional column layout (header check), authorised / opinion /
negative / withdrawn rows, the Union Register fast path (a positive opinion the
Commission has already decided is published as authorised with ec="register"),
the register's last-good-download cache used during a Commission outage, and
the outage page itself ("Server temporarily unavailable" served with HTTP 200).
"""
import datetime as dt
import json
import os
import shutil
import sys
import tempfile
import unittest

import openpyxl

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _helpers import SCRIPTS_DIR, run_script  # noqa: E402

HEADERS = {
    0: "Category", 1: "Name of medicine", 2: "EMA product number", 3: "Medicine status", 4: "Opinion status",
    6: "International non-proprietary name (INN) / common name", 7: "Active substance",
    8: "Therapeutic area (MeSH)", 11: "ATC code (human)", 15: "Therapeutic indication",
    16: "Accelerated assessment", 18: "Advanced therapy", 19: "Biosimilar", 20: "Conditional approval",
    21: "Exceptional circumstances", 22: "Generic", 23: "Orphan medicine", 24: "PRIME: priority medicine",
    25: "Marketing authorisation developer / applicant / holder", 26: "European Commission decision date",
    29: "Opinion adopted date", 30: "Withdrawal of application date", 31: "Marketing authorisation date",
    32: "Refusal of marketing authorisation date",
    33: "Withdrawal / expiry / revocation / lapse of marketing authorisation date",
    34: "Suspension of marketing authorisation date", 38: "Medicine URL",
}
NCOL = 40
EPAR = "https://www.ema.europa.eu/en/medicines/human/EPAR/"


def row(cells):
    """A sheet row: {column index: value} -> list of NCOL cells."""
    r = [None] * NCOL
    for idx, v in cells.items():
        r[int(idx)] = v
    return r


def medicine(name, num, status, *, opinion=None, op_date=None, ma_date=None, ec_date=None, inn=None,
             withdrawn=None, extra=None):
    cells = {0: "Human", 1: name, 2: f"{num}/0000" if status == "Opinion" else num, 3: status, 4: opinion,
             6: inn or (name.lower() + "mab"), 7: inn or (name.lower() + "mab"), 8: "Test area", 11: "L01XX99",
             15: f"{name} is indicated for the treatment of adults with test disease.", 25: f"{name} Holder B.V.",
             26: ec_date, 29: op_date, 31: ma_date, 33: withdrawn, 38: EPAR + name.lower()}
    for k in list(cells):
        if cells[k] is None:
            del cells[k]
    if extra:
        cells.update(extra)
    return row(cells)


def write_report(path, medicines, generated=dt.datetime(2026, 10, 20)):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Medicine"
    ws.append(row({0: "Human medicines", 3: generated}))          # row 1: title + generation date
    for _ in range(7):                                             # rows 2-8: EMA's preamble
        ws.append(row({0: "…"}))
    ws.append(row(HEADERS))                                      # row 9: header (index 8)
    ws.append(row({0: "Human medicines only"}))                  # row 10 (index 9): skipped by the script
    for m in medicines:
        ws.append(m)
    wb.save(path)


def register_record(ema_num, date, kind="Centralised - Authorisation", cat="ch", page_id="2049"):
    return json.dumps({"cat": cat, "name": {"id": page_id, "en": "Test"},
                       "decision": {"ema_num": ema_num, "type": kind, "date": date}})


def write_register(path, records, wrap=True):
    lines = ['<html><body><script>var decisions = [']
    lines += [r + "," for r in records]
    lines += ['];</script></body></html>']
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines if wrap else records) + "\n")


OUTAGE_PAGE = "<html><head><title>Server temporarily unavailable</title></head><body>Sorry.</body></html>\n"


class BuildEmaDataTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        # a private copy of the script + its helper module, so .sources.json and
        # the register cache land in the temp folder, not in the repo
        self.script = os.path.join(self.dir, "build-ema-data.py")
        shutil.copy(os.path.join(SCRIPTS_DIR, "build-ema-data.py"), self.script)
        shutil.copy(os.path.join(SCRIPTS_DIR, "agephrases.py"), os.path.join(self.dir, "agephrases.py"))
        os.makedirs(os.path.join(self.dir, "smpc"))
        shutil.copy(os.path.join(SCRIPTS_DIR, "smpc", "eu_registration.py"), os.path.join(self.dir, "smpc", "eu_registration.py"))
        shutil.copy(os.path.join(SCRIPTS_DIR, "smpc", "scrambled.py"), os.path.join(self.dir, "smpc", "scrambled.py"))
        self.xlsx = os.path.join(self.dir, "ema.xlsx")
        self.out = os.path.join(self.dir, "out", "ema-medicines.json")
        os.makedirs(os.path.dirname(self.out))
        self.cache = os.path.join(os.path.dirname(self.out), "eu-register-decisions.json")
        self.sources = os.path.join(self.dir, ".sources.json")
        write_report(self.xlsx, [
            medicine("Alphazon", "EMEA/H/C/006001", "Authorised", ma_date=dt.datetime(2026, 9, 1), op_date=dt.datetime(2026, 6, 25)),
            # authorised, MA-date column empty: the Commission decision date is the authorisation date
            medicine("Ecfallback", "EMEA/H/C/006005", "Authorised", ec_date=dt.datetime(2026, 7, 7), op_date=dt.datetime(2026, 4, 30)),
            # positive opinion the Commission has already decided (Union Register)
            medicine("Betarix", "EMEA/H/C/006002", "Opinion", opinion="Positive", op_date=dt.datetime(2026, 8, 20)),
            # positive opinion, decision still pending
            medicine("Gammaflu", "EMEA/H/C/006003", "Opinion", opinion="Positive", op_date=dt.datetime(2026, 9, 18)),
            # positive opinion whose only register decision predates the opinion (an older procedure) -> still pending
            medicine("Deltavir", "EMEA/H/C/006004", "Opinion", opinion="Positive", op_date=dt.datetime(2026, 9, 25)),
            medicine("Negatol", "EMEA/H/C/006006", "Opinion", opinion="Negative", op_date=dt.datetime(2026, 9, 18)),
            medicine("Oldone", "EMEA/H/C/001000", "Withdrawn", ma_date=dt.datetime(2015, 1, 1), withdrawn=dt.datetime(2026, 3, 3)),
            # veterinary rows are ignored
            row({0: "Veterinary", 1: "Dogmed", 2: "EMEA/V/C/000001", 3: "Authorised", 31: dt.datetime(2026, 9, 1), 38: EPAR + "dogmed"}),
        ])

    def tearDown(self):
        self.tmp.cleanup()

    def test_stray_characters_of_the_table_are_cleaned(self):
        wb = openpyxl.load_workbook(self.xlsx)
        ws = next(w for w in wb if any(c.value == "Alphazon" for r in w.iter_rows() for c in r))
        cell = next(r for r in ws.iter_rows() if any(c.value == "Alphazon" for c in r))[15]
        cell.value = "Treatment at the patient\x92s home, ages 6\x9617."
        wb.save(self.xlsx)
        run_script(self.script, self.xlsx, self.out, "", cwd=self.dir)
        with open(self.out, encoding="utf-8") as f:
            rec = next(m for m in json.load(f)["authorised"] if m["n"] == "Alphazon")
        self.assertEqual(rec["ind"], "Treatment at the patient\u2019s home, ages 6\u201317.")

    def test_smpc_indication_keeps_its_paragraphs(self):
        """Section 4.1 per tablet strength: one line per paragraph, or the badges mix the populations."""
        scripts = os.path.join(self.dir, "scripts")
        os.makedirs(scripts)
        shutil.copytree(os.path.join(self.dir, "smpc"), os.path.join(scripts, "smpc"))
        os.makedirs(os.path.join(self.dir, "smpc-data"))
        for f in ("build-ema-data.py", "agephrases.py"):
            shutil.copy(os.path.join(SCRIPTS_DIR, f), os.path.join(scripts, f))
        text = "▸ Alphazon 2.5 mg tablets\n\nAdults\n\nPrevention of  stroke in adults.\n\n▸ Alphazon 5 mg tablets\n\n•     Treatment of VTE."
        with open(os.path.join(self.dir, "smpc-data", "alphazon.json"), "w", encoding="utf-8") as f:
            json.dump({"retrieved": "2026-12-21", "sections": {"4.1": {"text": text}}}, f)
        run_script(os.path.join(scripts, "build-ema-data.py"), self.xlsx, self.out, "", cwd=self.dir)
        with open(self.out, encoding="utf-8") as f:
            rec = next(m for m in json.load(f)["authorised"] if m["n"] == "Alphazon")
        self.assertEqual(rec["indSrc"], "smpc")
        self.assertEqual(rec["ind"], "▸ Alphazon 2.5 mg tablets\nAdults\nPrevention of stroke in adults.\n▸ Alphazon 5 mg tablets\n• Treatment of VTE.")
        # a scrambled 4.1 (font without character map) is not copied: EMA's own table wording stays
        with open(os.path.join(self.dir, "smpc-data", "alphazon.json"), "w", encoding="utf-8") as f:
            json.dump({"retrieved": "2026-12-21", "sections": {"4.1": {"text": "Prevention RI\x03VWURNH"}}}, f)
        run_script(os.path.join(scripts, "build-ema-data.py"), self.xlsx, self.out, "", cwd=self.dir)
        with open(self.out, encoding="utf-8") as f:
            rec = next(m for m in json.load(f)["authorised"] if m["n"] == "Alphazon")
        self.assertNotEqual(rec.get("indSrc"), "smpc")
        self.assertNotIn("\x03", rec["ind"])

    def test_label_of_another_authorisation_gives_no_indication_and_numbers_are_kept(self):
        scripts = os.path.join(self.dir, "scripts")
        os.makedirs(scripts)
        shutil.copytree(os.path.join(self.dir, "smpc"), os.path.join(scripts, "smpc"))
        os.makedirs(os.path.join(self.dir, "smpc-data"))
        for f in ("build-ema-data.py", "agephrases.py"):
            shutil.copy(os.path.join(SCRIPTS_DIR, f), os.path.join(scripts, f))
        with open(os.path.join(self.dir, "smpc-data", "alphazon.json"), "w", encoding="utf-8") as f:
            json.dump({"retrieved": "2026-12-21", "euNumbers": ["EU/1/25/2006"], "sections": {"4.1": {"text": "Text of the old authorisation."}}}, f)
        lists = []
        for name, rows in (("act", [("EU/1/26/2093", "Alphazon")] + [(f"EU/1/10/{i}", f"Filler {i}") for i in range(3000, 4000)]),
                           ("nact", [("EU/1/15/700", "Oldone")] + [(f"EU/1/11/{i}", f"Ended {i}") for i in range(4000, 4300)])):
            lists.append(os.path.join(self.dir, f"reg_hum_{name}.htm"))
            with open(lists[-1], "w", encoding="utf-8") as f:
                f.write("var x = [\n" + "".join(json.dumps({"eu_num": {"display": e}, "name": n}, separators=(",", ":")) + ",\n" for e, n in rows) + "];\n")
        build = lambda *a: run_script(os.path.join(scripts, "build-ema-data.py"), self.xlsx, self.out, "", *a, cwd=self.dir)  # noqa: E731
        for args in (lists, []):                       # second build: the register does not answer
            res = build(*args)
            with open(self.out, encoding="utf-8") as f:
                data = json.load(f)
            rec = next(m for m in data["authorised"] if m["n"] == "Alphazon")
            self.assertEqual(rec["eu"], "EU/1/26/2093")
            self.assertEqual(next(g for g in data["gone"] if g["n"] == "Oldone")["eu"], "EU/1/15/700")
            self.assertNotIn("indSrc", rec)
            self.assertEqual(rec["ind"], "Alphazon is indicated for the treatment of adults with test disease.")
            self.assertIn("label text refused", res.stdout)

    def build(self, register_path):
        return run_script(self.script, self.xlsx, self.out, register_path or "", cwd=self.dir)

    def read(self):
        with open(self.out, encoding="utf-8") as f, open(self.sources, encoding="utf-8") as g:
            return json.load(f), json.load(g)

    def cache_decisions(self):
        with open(self.cache, encoding="utf-8") as f:
            return json.load(f)["decisions"]

    # ---- EMA report ---------------------------------------------------------------
    def test_report_rows_are_classified(self):
        self.build(None)
        data, sources = self.read()
        self.assertEqual(data["generated"], "2026-10-20")
        names = lambda key: [m["n"] for m in data[key]]  # noqa: E731
        self.assertEqual(names("authorised"), ["Alphazon", "Ecfallback"])
        self.assertEqual(names("pipeline"), ["Deltavir", "Gammaflu", "Betarix"])      # newest opinion first
        self.assertEqual(names("gone"), ["Negatol", "Oldone"])                   # newest event first
        alpha = data["authorised"][0]
        self.assertEqual((alpha["d"], alpha["op"], alpha["num"]), ("2026-09-01", "2026-06-25", "EMEA/H/C/006001"))
        self.assertEqual(data["authorised"][1]["d"], "2026-07-07")                   # EC decision date fallback
        self.assertEqual(data["pipeline"][2]["num"], "EMEA/H/C/006002")               # suffix /0000 stripped
        self.assertTrue(all(m["outcome"] == "positive" for m in data["pipeline"]))
        self.assertEqual((data["gone"][0]["st"], data["gone"][0]["e"]), ("Negative CHMP opinion", "2026-09-18"))
        self.assertEqual((data["gone"][1]["st"], data["gone"][1]["e"]), ("Withdrawn", "2026-03-03"))
        self.assertIn("alphazonmab", data["byInn"])
        self.assertEqual(sources["euRegisterDecisions"], 0)
        self.assertFalse(sources["euRegisterFromCache"])
        self.assertFalse(os.path.exists(self.cache))

    def test_changed_column_layout_refuses_to_build(self):
        wb = openpyxl.load_workbook(self.xlsx)
        ws = wb["Medicine"]
        ws.cell(row=9, column=32).value = "Some new column"          # the MA-date header moved
        wb.save(self.xlsx)
        res = run_script(self.script, self.xlsx, self.out, "", cwd=self.dir, check=False)
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("layout changed", res.stderr)
        self.assertFalse(os.path.exists(self.out))

    # ---- CHMP opinion wording + date (opinion-indications.json) ----------------------
    def opinions(self, **by_num):
        with open(os.path.join(os.path.dirname(self.out), "opinion-indications.json"), "w", encoding="utf-8") as f:
            json.dump({k.replace("_", "/"): v for k, v in by_num.items()}, f)

    def test_missing_opinion_date_comes_from_the_opinion_never_from_the_commission_column(self):
        # Tachymist, 10.12.2026: opinion date empty, the date sits in the Commission-decision column
        write_report(self.xlsx, [medicine("Tachyx", "EMEA/H/C/006292", "Opinion", opinion="Positive", ec_date=dt.datetime(2026, 12, 10))])
        res = self.build(None)
        data, _ = self.read()
        self.assertEqual((data["pipeline"], data["authorised"]), ([], []))
        self.assertIn("in no list of the app: Tachyx (EMEA/H/C/006292, Opinion)", res.stdout)
        self.opinions(**{"EMEA_H_C_006292": {"date": "2026-12-10", "outcome": "positive", "ind": None}})
        self.build(None)
        data, _ = self.read()
        self.assertEqual([(m["n"], m["op"], m["outcome"]) for m in data["pipeline"]], [("Tachyx", "2026-12-10", "positive")])
        self.assertEqual(data["authorised"], [])
        # the opinion page must agree with the table on the outcome
        self.opinions(**{"EMEA_H_C_006292": {"date": "2026-12-10", "outcome": "negative", "ind": None}})
        self.build(None)
        self.assertEqual(self.read()[0]["pipeline"], [])

    def test_full_opinion_wording_replaces_the_abbreviated_table_cell(self):
        full = "Gammaflu is indicated for prevention of influenza in individuals 50 years of age and older."
        self.opinions(**{"EMEA_H_C_006003": {"date": "2026-09-18", "outcome": "positive", "ind": full, "retrieved": "2026-12-16"}})
        self.build(None)
        pend = {m["n"]: m for m in self.read()[0]["pipeline"]}
        self.assertEqual((pend["Gammaflu"]["ind"], pend["Gammaflu"]["indSrc"], pend["Gammaflu"]["indRet"]), (full, "opinion", "2026-12-16"))
        self.assertNotIn("indSrc", pend["Deltavir"])                    # none fetched: table wording, shown as abbreviated

    # ---- EU Union Register ---------------------------------------------------------
    def test_register_decision_publishes_pending_medicine_as_authorised(self):
        reg = os.path.join(self.dir, "reg_last.htm")
        write_register(reg, [
            register_record("EMEA/H/C/006002/0000", "01/10/2026"),                         # Betarix: decided
            register_record("EMEA/H/C/006004/0000", "01/05/2026"),                         # Deltavir: older than its opinion
            register_record("EMEA/H/C/006001/II/0007", "15/09/2026", kind="Centralised - Variation"),  # not an authorisation
            register_record("EMEA/V/C/000001", "02/10/2026", cat="v"),                      # veterinary
            '{"cat":"ch","name":{"id":"1"},"decision":{"type":"Centralised - Authorisation","date":"03/10/2026"}}',  # no EMA number
            '{"cat":"ch", this is not json',                                                 # must be skipped, not fatal
        ])
        res = self.build(reg)
        data, sources = self.read()
        self.assertEqual([m["n"] for m in data["pipeline"]], ["Deltavir", "Gammaflu"])
        beta = next(m for m in data["authorised"] if m["n"] == "Betarix")
        self.assertEqual((beta["d"], beta["op"], beta["ec"]), ("2026-10-01", "2026-08-20", "register"))
        self.assertEqual([m["n"] for m in data["authorised"]], ["Betarix", "Alphazon", "Ecfallback"])
        self.assertIn("applied to 1 pending: Betarix", res.stdout)
        # the good download is remembered for outage days
        self.assertEqual(self.cache_decisions(), {"EMEA/H/C/006002": {"d": "2026-10-01", "id": "2049"},
                                 "EMEA/H/C/006004": {"d": "2026-05-01", "id": "2049"}})
        self.assertEqual(sources["euRegisterDecisions"], 2)
        self.assertFalse(sources["euRegisterFromCache"])
        self.assertEqual(sources["euRegister"]["url"], "https://ec.europa.eu/health/documents/community-register/html/reg_last.htm")

    def test_earliest_decision_wins_for_the_same_procedure(self):
        reg = os.path.join(self.dir, "reg_last.htm")
        write_register(reg, [register_record("EMEA/H/C/006002/0000", "08/10/2026", page_id="2"),
                             register_record("emea/h/c/006002/0000", "01/10/2026", page_id="1")])
        self.build(reg)
        self.assertEqual(self.cache_decisions()["EMEA/H/C/006002"], {"d": "2026-10-01", "id": "1"})

    def test_outage_page_falls_back_to_the_last_good_download(self):
        reg = os.path.join(self.dir, "reg_last.htm")
        write_register(reg, [register_record("EMEA/H/C/006002/0000", "01/10/2026")])
        self.build(reg)
        # today the Commission serves its outage page (HTTP 200, no decision records)
        with open(reg, "w", encoding="utf-8") as f:
            f.write(OUTAGE_PAGE)
        res = self.build(reg)
        data, sources = self.read()
        self.assertEqual(next(m for m in data["authorised"] if m["n"] == "Betarix")["d"], "2026-10-01")
        self.assertTrue(sources["euRegisterFromCache"])
        self.assertEqual(sources["euRegisterDecisions"], 1)
        self.assertIn("applied to 1 pending: Betarix", res.stdout)
        # the cache keeps the good decisions, the outage page never overwrites it
        self.assertEqual(list(self.cache_decisions()), ["EMEA/H/C/006002"])

    def test_missing_register_and_no_cache_leaves_pending_list_unverified(self):
        res = self.build(os.path.join(self.dir, "does-not-exist.htm"))
        data, sources = self.read()
        self.assertIn("Betarix", [m["n"] for m in data["pipeline"]])
        self.assertIn("register not available", res.stdout)
        self.assertIsNone(sources["euRegister"])


if __name__ == "__main__":
    unittest.main()
