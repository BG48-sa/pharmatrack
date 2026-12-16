#!/usr/bin/env python3
"""New uses (extensions of indication) of authorised EU medicines, before the label changes.

WHY THIS EXISTS
  The CHMP recommends a new use months before the SmPC carries it. The app only
  showed the SmPC, so Keytruda's new use of 10.12.2026 was invisible until the
  label changed (review of 14.12.2026). EMA publishes these opinions — and the
  applications for a new use that companies withdraw — in its list of
  post-authorisation procedures; that list names medicine and date only.

HOW
  1. EMA's list (JSON, one download): opinions of the last WINDOW days and
     applications withdrawn in the last WITHDRAWN_DAYS.
  2. EMA's page of each procedure, fetched ONCE: the exact wording and the
     procedure number (VR-0000343413). EMA sets new words in bold and removed
     words struck through ("from ~28 days~ *birth* to less than 18 years") —
     the marks are part of the meaning and are kept.
  3. The Commission's Union Register (the page the daily job already has) names
     the same procedure number with the decision date. That exact match, for the
     same medicine, is the ONLY thing that turns an opinion into a decision.
  Pages are spaced and fetching stops at the first refusal (403 / 429); the rest
  waits for the next run. If the list cannot be read the old file stays as is.

OUTPUT  {"generated": <date of EMA's list>, "items": [
          {key, num, slug, name, kind: opinion|withdrawn, date, url, proc, change,
           text: [[[mark, words], …] per paragraph], decided, state, read}]}
        mark  '' unchanged · 'n' new · 'o' removed
        state pending    positive opinion, and the register has no decision on this procedure
                         (or no decision of any kind on the medicine since the opinion)
              unknown    the register has SOME decision on the medicine since the opinion, but
                         the procedure number is not known yet — decided or not cannot be said
              decided    decided, the app's SmPC is older than the decision
              done       decided, and the SmPC in the app is at least that new
              withdrawn  the company withdrew the application

  python3 scripts/build-eu-extensions.py <postauth.json> <newproc.htm> [eu-extensions.json]
"""
import datetime as dt
import html
import importlib.util
import json
import os
import re
import sys
import time
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("opinion_indications", os.path.join(HERE, "build-opinion-indications.py"))
_op = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_op)
fetch = _op.fetch

PAUSE_S = float(os.environ.get("OPINION_PAUSE_S", "20"))
MAX_FETCH = int(os.environ.get("EXTENSION_MAX_FETCH", "12"))
WINDOW = 150            # days; the register page goes back six months, so a decision cannot be missed
WITHDRAWN_DAYS = 365
DECIDED_DAYS = 120      # how long a decided use is announced when the app's SmPC has no date to compare
REREAD_DAYS = 5         # a page read before EMA attached the summary PDF has no procedure number yet

LEAD = re.compile(r"The CHMP adopted (?:an?|the|two|three)\s+(.{3,160}?)\s*,?\s+as follows\s*:", re.I)
STOP = re.compile(r"^\W*(For information\b|The full indications?\b|Detailed recommendations for the use of\b|New text in\b|Note: )", re.I)
PROC = re.compile(r"\((?:[A-Z]{1,3}[-/ ])?(?:EMA/)?(VR|X|WS|R)[-/ ]?(\d{10})\b")
ASKED = re.compile(r"What (?:change|changes) had the company applied for\?", re.I)


def iso(dmy):
    m = re.match(r"(\d{2})/(\d{2})/(\d{4})$", str(dmy or "").strip())
    return f"{m.group(3)}-{m.group(2)}-{m.group(1)}" if m else None


def runs(fragment, marks=True):
    """One paragraph of HTML -> [[mark, words], …], neighbours with the same mark joined."""
    out, depth = [], {"n": 0, "o": 0}
    for tag, text in re.findall(r"(<[^>]+>)|([^<]+)", fragment):
        if tag:
            m = re.match(r"<(/?)(strong|b|s|strike|del)\b", tag, re.I)
            if m and marks:
                k = "n" if m.group(2).lower() in ("strong", "b") else "o"
                depth[k] = max(0, depth[k] + (-1 if m.group(1) else 1))
            continue
        words = html.unescape(text).replace("​", "")
        mark = "o" if depth["o"] else "n" if depth["n"] else ""
        if out and (out[-1][0] == mark or not words.strip()):
            out[-1][1] += words
        else:
            out.append([mark, words])
    out = [[m, re.sub(r"\s+", " ", w)] for m, w in out]
    if out:
        out[0][1] = out[0][1].lstrip()
        out[-1][1] = out[-1][1].rstrip()
    return [r for r in out if r[1]]


def plain(paragraph):
    return "".join(w for _, w in paragraph)


def blocks(body):
    """Paragraphs, headings and list items of a page body, in order."""
    for m in re.finditer(r"(?is)<(p|h[2-6]|li)\b[^>]*>(.*?)(?=</\1>|<(?:p|h[2-6]|li|ul|ol)\b)", body):
        yield m.group(1).lower(), m.group(2)


def parse_page(raw, kind):
    """{'proc', 'change', 'text'} — text is None when the page does not have the known layout."""
    body = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", raw[max(0, raw.find("<body")):])
    flat = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", body)))
    m = PROC.search(flat)
    out = {"proc": m.group(2) if m else None, "change": None, "text": None}
    if kind == "withdrawn":
        i = ASKED.search(body)
        if i:
            part = body[i.end():]
            nxt = re.search(r"(?i)<h[2-6]\b", part)
            text = [p for _, f in blocks(part[:nxt.start()] if nxt else "") if (p := runs(f, marks=False))]
            out["text"] = text or None
        return out
    marked = bool(re.search(r"New text in\b", flat))
    text, started, ended = [], False, False
    for tag, frag in blocks(body):
        p = runs(frag, marks=marked)
        words = plain(p)
        if not started:
            lead = LEAD.search(words)
            if lead:
                started = True
                out["change"] = lead.group(1).strip()
            continue
        if STOP.match(words):
            ended = True
            break
        if p:
            text.append(([["", "• "]] if tag == "li" else []) + p)
    # No known end = the layout changed: no guess.
    if ended and len("".join(map(plain, text))) >= 25:
        out["text"] = text
    return out


def decisions(path):
    """Union Register: {procedure number: {medicine name: decision date}} and {medicine name: [(date, {procedure numbers})]}."""
    reg, by_name = {}, {}
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return reg, by_name
    for m in re.finditer(r'^\{"cat":.*\},?$', text, re.M):
        try:
            r = json.loads(m.group(0).rstrip(","))
        except json.JSONDecodeError:
            continue
        dec = r.get("decision") or {}
        if r.get("cat") != "ch" or not re.match(r"\d{4}-\d{2}-\d{2}", str(dec.get("date") or "")):
            continue
        name, day = norm((r.get("name") or {}).get("display")), dec["date"][:10]
        nums = set(re.findall(r"\b\d{10}\b", str(dec.get("ema_num") or "")))
        by_name.setdefault(name, []).append((day, nums))
        for num in nums:
            reg.setdefault(num, {})[name] = day
    return reg, by_name


def norm(name):
    return re.sub(r"[^a-z0-9]+", " ", html.unescape(str(name or "")).split(" (")[0].lower()).strip()


def label_date(fe, slug):
    """EMA-side date of the SmPC in the app. The download date is no evidence of its age."""
    try:
        d = json.load(open(os.path.join(fe, "smpc-data", f"{slug}.json"), encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return str(d.get("emaUpdated") or d.get("sourceModified") or "")[:10] or None


def days(a, b):
    return (dt.date.fromisoformat(b) - dt.date.fromisoformat(a)).days


def main():
    src, regfile = sys.argv[1], sys.argv[2]
    out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(HERE, "..", "eu-extensions.json")
    fe = os.path.dirname(os.path.abspath(out))
    today = os.environ.get("EXTENSION_TODAY") or dt.date.today().isoformat()
    feed = json.load(open(src, encoding="utf-8"))
    rows = feed.get("data") or []
    if len(rows) < 50:
        sys.exit(f"EMA's post-authorisation list has only {len(rows)} rows — old file kept")
    meds = {m["num"]: m for m in json.load(open(os.path.join(fe, "ema-medicines.json"), encoding="utf-8"))["authorised"] if m.get("num")}
    try:
        old = {i["key"]: i for i in json.load(open(out, encoding="utf-8"))["items"]}
    except (OSError, ValueError, KeyError):
        old = {}

    items, unknown = [], []
    for r in rows:
        if r.get("category") != "Human":
            continue
        status = r.get("post_authorisation_procedure_status")
        if status == "Opinion" and str(r.get("post_authorisation_opinion_status")).lower() == "positive":
            kind, date = "opinion", iso(r.get("post_authorisation_opinion_date"))
        elif status == "Application withdrawn":
            kind, date = "withdrawn", iso(r.get("withdrawal_of_application_date"))
        else:
            continue
        key = (r.get("medicine_url") or "").rstrip("/").split("/")[-1]
        if not date or not key or days(date, today) > (WINDOW if kind == "opinion" else WITHDRAWN_DAYS):
            # an opinion the Commission never decided stays until it is resolved, at most a year
            if not (date and (old.get(key) or {}).get("state") in ("pending", "unknown") and days(date, today) <= 365):
                continue
        num = "/".join(x.strip() for x in str(r.get("ema_product_number") or "").split("/")[:4]).upper()
        med = meds.get(num)
        if not med:
            unknown.append(f"{r.get('name_of_medicine')} ({num})")
            continue
        slug = re.sub(r"-previously-.*$", "", (med.get("url") or "").split("/EPAR/")[-1].strip())
        it = {"key": key, "num": num, "slug": slug, "name": med["n"], "kind": kind, "date": date, "url": r["medicine_url"],
              "proc": None, "change": None, "text": None, "decided": None, "state": kind if kind == "withdrawn" else "unknown", "read": None}
        have = old.get(key)
        if have and have.get("date") == date:
            it.update({k: have.get(k) for k in ("proc", "change", "text", "decided", "read", "state")})
        items.append(it)

    # --- pages: newest first; again only for what an earlier reading lacked ------
    items.sort(key=lambda i: (i["date"], i["key"]), reverse=True)
    todo = [i for i in items if not i["read"]]
    todo += [i for i in items if i["read"] and not i["decided"] and (not i["text"] or (i["kind"] == "opinion" and not i["proc"]))
             and days(i["read"], today) >= REREAD_DAYS]
    got, problems = 0, []
    for k, it in enumerate(todo[:MAX_FETCH]):
        if k:
            time.sleep(PAUSE_S)
        try:
            p = parse_page(fetch(it["url"]), it["kind"])
        except urllib.error.HTTPError as e:
            problems.append(f"{it['name']}: HTTP {e.code}")
            if e.code in (403, 429):
                problems.append("EMA refused — stopped, the rest waits for the next run")
                break
            continue
        except Exception as e:  # noqa: BLE001 — a network hiccup must not stop the daily job
            problems.append(f"{it['name']}: {type(e).__name__}")
            continue
        it.update({k2: v for k2, v in p.items() if v})
        it["read"] = today
        got += 1
        if not p["text"]:
            problems.append(f"{it['name']} ({it['key']}): wording not found on the page")

    # --- decisions ---------------------------------------------------------------
    reg, by_name = decisions(regfile)
    taken = {i["proc"] for i in items if i["proc"]}

    def silent(it):
        """No decision since the opinion that could be about it (one that belongs to another known opinion cannot)."""
        return not any(day >= it["date"] and not (nums and nums <= taken) for day, nums in by_name.get(norm(it["name"]), []))

    for it in items:
        if it["kind"] != "opinion":
            continue
        hit = (reg.get(it["proc"] or "") or {}).get(norm(it["name"]))
        if hit and hit >= it["date"]:
            it["decided"] = hit
        if it["decided"]:
            have = label_date(fe, it["slug"])
            done = (have and have >= it["decided"]) or days(it["decided"], today) > DECIDED_DAYS
            it["state"] = "done" if done else "decided"
        elif reg:       # register unreadable today: the last known state stays
            it["state"] = "pending" if it["proc"] or silent(it) else "unknown"

    stamp = str((feed.get("meta") or {}).get("timestamp") or "")[:10]
    body = {"generated": stamp if re.match(r"\d{4}-\d{2}-\d{2}$", stamp) else today, "items": items}
    with open(out, "w", encoding="utf-8") as f:
        json.dump(body, f, ensure_ascii=False, indent=1)
        f.write("\n")
    n = {s: sum(1 for i in items if i["state"] == s) for s in ("pending", "unknown", "decided", "done", "withdrawn")}
    print(f"[eu-extensions] EMA list of {body['generated']}: " + ", ".join(f"{v} {k}" for k, v in n.items())
          + f"; wording for {sum(1 for i in items if i['text'])} of {len(items)}; fetched {got} now"
          + (f"; register: {len(reg)} procedure numbers" if reg else "; register unavailable — earlier decisions kept")
          + (f"; not an authorised medicine in the app: {', '.join(unknown)}" if unknown else "")
          + ("; " + "; ".join(problems) if problems else ""))


if __name__ == "__main__":
    main()
