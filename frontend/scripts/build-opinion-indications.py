#!/usr/bin/env python3
"""Full proposed indication + adoption date of every medicine with a CHMP opinion.

WHY THIS EXISTS
  Between the CHMP opinion and the first SmPC the app only had the wording of
  EMA's medicines table. That cell is an abbreviation and can be BROADER than
  the opinion (14.12.2026 review): mFlusiva "adults" — opinion: 50 years and
  older; Yorlivi "PSC in adults" — opinion: large-duct PSC after conventional
  treatment failed; Beqalzi without its two required prior therapies. The table
  can also lack the opinion date (Tachymist: the date sat in the Commission-
  decision column), and a row without one never reached the Expected list.

  EMA's public page of the medicine carries both, in fixed wording: "On <date>,
  the Committee … adopted a positive opinion" and "The full indication is: …".

HOW
  Reads the EMA table, takes every Human row with status Opinion, and fetches
  the page ONCE per opinion (the result is committed in
  opinion-indications.json; an entry is fetched again only when the table names
  a different opinion date). Requests are spaced and the run stops at the first
  refusal (HTTP 403 / 429) — what is missing is fetched by a later run, and
  until then the app says that the wording is EMA's abbreviated summary.
  Never fatal: without this file the old behaviour remains, labelled as such.

OUTPUT  { "<EMA number>": {name, slug, date, outcome, ind, retrieved, url} }
        build-ema-data.py reads it from the folder of its output file.

  python3 scripts/build-opinion-indications.py /tmp/ema.xlsx [opinion-indications.json]
"""
import datetime as dt
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "smpc"))
from scrambled import clean_text  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
PAUSE_S = float(os.environ.get("OPINION_PAUSE_S", "20"))
MAX_FETCH = int(os.environ.get("OPINION_MAX_FETCH", "30"))
UA = {"User-Agent": "Mozilla/5.0"}

# What follows the indication on EMA's page.
END = re.compile(r"Detailed recommendations for the use of")
DATE = re.compile(r"On (\d{1,2}) (January|February|March|April|May|June|July|August|September|October|November|December) "
                  r"(\d{4}),? the Committee for Medicinal Products for Human Use \(CHMP\) adopted an? (positive|negative) opinion", re.I)
MONTHS = {m: i for i, m in enumerate(("january february march april may june july august september october november "
                                      "december").split(), 1)}


def page_text(raw):
    """Visible text of the page body, one line, list items marked with a bullet."""
    body = re.sub(r"(?is)<head\b.*?</head>|<(script|style)\b.*?</\1>", " ", raw)
    body = re.sub(r"(?i)<li\b[^>]*>", " • ", body)
    body = re.sub(r"(?i)<su([bp])\b[^>]*>(.*?)</su\1>", r"\2", body)
    body = re.sub(r"<[^>]+>", " ", body)
    return re.sub(r"\s+", " ", clean_text(html.unescape(body)).replace("​", "")).strip()


def parse_page(raw):
    """{'date', 'outcome', 'ind'} — each None when the page does not state it."""
    text = page_text(raw)
    out = {"date": None, "outcome": None, "ind": None}
    m = DATE.search(text)
    if m:
        out["date"] = f"{m.group(3)}-{MONTHS[m.group(2).lower()]:02d}-{int(m.group(1)):02d}"
        out["outcome"] = m.group(4).lower()
    i = re.search(r"The full indications?\b", text)
    if i:
        rest = text[i.start():]
        # "The full indication is: …" — or "The full indication for <product> is: …",
        # repeated per strength; then the sentence itself belongs to the wording.
        plain = re.match(r"The full indications? (?:is|are)\s*:?\s*", rest)
        ind = rest[plain.end():] if plain else rest
        end = END.search(ind)
        # No known end marker = the page layout changed: no guess.
        ind = ind[:end.start()].strip() if end else ""
        ind = re.sub(r"\s+([.,;:)])", r"\1", re.sub(r"\(\s+", "(", ind))
        if len(ind) >= 25:
            out["ind"] = ind
    return out


def opinion_rows(xlsx):
    import openpyxl
    ws = openpyxl.load_workbook(xlsx, read_only=True)["Medicine"]
    rows = list(ws.iter_rows(values_only=True))
    head = next(i for i, r in enumerate(rows[:20]) if r and "Medicine status" in r)
    col = {str(h).strip(): i for i, h in enumerate(rows[head]) if h}
    for r in rows[head + 1:]:
        if r[col["Category"]] != "Human" or not str(r[col["Medicine status"]] or "").startswith("Opinion"):
            continue
        url = str(r[col["Medicine URL"]] or "").strip()
        num = "/".join(str(r[col["EMA product number"]] or "").strip().split("/")[:4]).upper()
        if num and "/EPAR/" in url:
            yield {"num": num, "name": str(r[col["Name of medicine"]]).strip(), "url": url,
                   "date": iso(r[col["Opinion adopted date"]])}


def iso(v):
    if isinstance(v, (dt.datetime, dt.date)):
        return v.strftime("%Y-%m-%d")
    m = re.match(r"(\d{2})/(\d{2})/(\d{4})", str(v or ""))
    return f"{m.group(3)}-{m.group(2)}-{m.group(1)}" if m else None


def needs_fetch(row, have):
    if not have or not have.get("ind"):
        return True
    return bool(row["date"] and have.get("tableDate") and row["date"] != have["tableDate"])


def fetch(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
        return r.read().decode("utf-8", "replace")


def main():
    xlsx = sys.argv[1] if len(sys.argv) > 1 else "/tmp/ema.xlsx"
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "..", "opinion-indications.json")
    try:
        with open(out, encoding="utf-8") as f:
            store = json.load(f)
    except (OSError, ValueError):
        store = {}
    rows = list(opinion_rows(xlsx))
    todo = [r for r in rows if needs_fetch(r, store.get(r["num"]))]
    got, problems = 0, []
    for k, r in enumerate(todo[:MAX_FETCH]):
        if k:
            time.sleep(PAUSE_S)
        try:
            p = parse_page(fetch(r["url"]))
        except urllib.error.HTTPError as e:
            problems.append(f"{r['name']}: HTTP {e.code}")
            if e.code in (403, 429):
                problems.append("EMA refused — stopped, the rest waits for the next run")
                break
            continue
        except Exception as e:  # noqa: BLE001 — a network hiccup must not stop the daily job
            problems.append(f"{r['name']}: {type(e).__name__}")
            continue
        if not p["ind"] and p["outcome"] != "negative":
            problems.append(f"{r['name']}: no full indication found on the page")
        if not (p["ind"] or p["date"]):
            continue
        store[r["num"]] = {"name": r["name"], "date": p["date"], "tableDate": r["date"], "outcome": p["outcome"], "ind": p["ind"],
                           "retrieved": dt.date.today().isoformat(), "url": r["url"]}
        got += 1
    with open(out, "w", encoding="utf-8") as f:
        json.dump(dict(sorted(store.items())), f, indent=1, ensure_ascii=False)
        f.write("\n")
    have = sum(1 for r in rows if (store.get(r["num"]) or {}).get("ind"))
    print(f"[opinion-indications] {len(rows)} opinions in EMA's table, full wording for {have}; fetched {got} now"
          + ("; " + "; ".join(problems) if problems else ""))


if __name__ == "__main__":
    main()
