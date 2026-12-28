#!/usr/bin/env python3
"""Build the EMA dataset bundled with the app.

Source: official EMA "Download medicine data" human-medicines report (xlsx).
  https://www.ema.europa.eu/en/documents/report/medicines-output-medicines-report_en.xlsx

EMA has no live, CORS-friendly query API, so we snapshot the authoritative
dataset into JSON. The report carries everything an EU-focused user needs:
marketing-authorisation date, CHMP opinion date (the "MA expected" signal),
therapeutic area / indication (disease search), ATC code, and the regulatory
flags that matter most to an EMA committee member — Advanced therapy (ATMP),
Orphan, PRIME, Conditional approval, Exceptional circumstances, Accelerated
assessment, Biosimilar, Generic.

Output shape (ema-medicines.json):
  {
    "generated": "YYYY-MM-DD",          # report generation date
    "byInn":      { "<inn key>": {d,n,u,b}, ... },   # INN -> earliest MA, for FDA-tab enrichment
    "authorised": [ EmaMedicine, ... ],  # all authorised human medicines, MA date desc
    "pipeline":   [ EmaPipelineItem, ...]# positive CHMP opinion, MA pending (EC decision imminent)
  }

EmaMedicine / EmaPipelineItem fields:
  n=name, inn, sub=active substance, d=MA date (or null), op=opinion date,
  area=therapeutic area (MeSH), atc, ind=therapeutic indication (truncated),
  url, atmp, orphan, prime, cond(itional), exc(eptional), acc(elerated),
  bio(similar), gen(eric), holder=MA holder/applicant.

Usage:
  curl -sL -A "Mozilla/5.0" -o /tmp/ema.xlsx <url-above>
  curl -sL -A "Mozilla/5.0" -o /tmp/newproc.htm \
    https://ec.europa.eu/health/documents/community-register/html/reg_last.htm
  python3 scripts/build-ema-data.py /tmp/ema.xlsx ema-medicines.json /tmp/newproc.htm \
    /tmp/reg_hum_act.htm /tmp/reg_hum_nact.htm      # optional: the register's complete lists (`eu`)

The third argument (or env EU_REGISTER) is optional: the EU Union Register page
"Adopted Commission Decisions of the last six months". EMA's report can lag the
European Commission by weeks (Onswik: Commission Decision of 20 Aug 2026, still
"Opinion" in EMA's table on 9 Sep 2026). The page embeds its list as JSON with
the EMA procedure number, so a pending medicine can be matched exactly; one
that already has a "Centralised - Authorisation" decision is published as
authorised with the decision date and flagged ec="register".
"""
import hashlib, html, json, os, re, sys, datetime
import openpyxl
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from agephrases import age_thresholds, age_phrases
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "smpc"))
import eu_registration
from scrambled import clean_text, scrambled_sections

SMPC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "smpc-data")


def smpc_indication(slug):
    """Section 4.1 of the SmPC extract for this EPAR slug (text, retrieval date), or None."""
    path = os.path.join(SMPC_DIR, f"{slug}.json")
    if not slug or not os.path.exists(path):
        return None
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except Exception:
        return None
    sec = (doc.get("sections") or {}).get("4.1") or {}
    text = (sec.get("text") or "").strip() if isinstance(sec, dict) else ""
    if not text or sec.get("missing") or "4.1" in scrambled_sections(doc.get("sections")):
        return None
    return text, doc.get("retrieved")

PARSER_VERSION = "ema-2026.12.28"   # bump when the mapping below changes
EMA_XLSX_URL = "https://www.ema.europa.eu/en/documents/report/medicines-output-medicines-report_en.xlsx"
# reg_last.htm is the page itself (HTTPS); the older newproc.htm address only
# redirects there over plain http://, so it is no longer used.
EU_REGISTER_URL = "https://ec.europa.eu/health/documents/community-register/html/reg_last.htm"

SRC = sys.argv[1] if len(sys.argv) > 1 else "/tmp/ema.xlsx"
OUT = sys.argv[2] if len(sys.argv) > 2 else "ema-medicines.json"
REGISTER = sys.argv[3] if len(sys.argv) > 3 else os.environ.get("EU_REGISTER", "")

# 0-based column indices in the EMA report (header on row 8, data from row 9).
C_CATEGORY = 0
C_NAME = 1
C_EMA_NUMBER = 2        # EMA product number, e.g. EMEA/H/C/006388
C_STATUS = 3            # Authorised / Opinion / Withdrawn / Refused / ...
C_OPINION_STATUS = 4    # Positive / Negative (outcome of the CHMP opinion)
C_INN = 6
C_SUBSTANCE = 7
C_AREA = 8             # Therapeutic area (MeSH)
C_ATC = 11
C_INDICATION = 15
C_ACCELERATED = 16
C_ATMP = 18            # Advanced therapy
C_BIOSIMILAR = 19
C_CONDITIONAL = 20
C_EXCEPTIONAL = 21
C_GENERIC = 22
C_ORPHAN = 23
C_PRIME = 24
C_HOLDER = 25
C_EC_DATE = 26
C_OPINION_DATE = 29
C_APP_WITHDRAWN_DATE = 30
C_MA_DATE = 31
C_REFUSAL_DATE = 32
C_MA_ENDED_DATE = 33   # withdrawal / expiry / revocation / lapse of MA
C_SUSPENDED_DATE = 34
C_URL = 38


def fmt_date(v):
    if v is None or v == "":
        return None
    if isinstance(v, (datetime.datetime, datetime.date)):
        return v.strftime("%Y-%m-%d")
    s = str(v).strip()
    for f in ("%d/%m/%Y", "%Y-%m-%d", "%d.%m.%Y"):
        try:
            return datetime.datetime.strptime(s[:10], f).strftime("%Y-%m-%d")
        except ValueError:
            pass
    return s[:10] or None


def yes(v):
    return str(v or "").strip().lower() == "yes"


# --- Drug-device combination flag (dev) --------------------------------------
# The EMA report has no pharmaceutical-form column, so the flag is inferred:
#   1. device-platform tokens inside the product name (inhaler families,
#      pre-filled pen suffixes) — covers most inhaled combos automatically;
#   2. a curated list of centrally authorised products whose device component
#      is integral (implants, delivery systems, on-body injectors).
# Deliberately conservative: only flag what is confidently a combination.
DEVICE_NAME_TOKENS = (
    # inhaler platforms (appear as the second word of the product name)
    "breezhaler", "ellipta", "respimat", "turbohaler", "turbuhaler",
    "spiromax", "genuair", "nexthaler", "diskus", "accuhaler", "aerosphere",
    "digihaler", "handihaler", "airmaster", "forspiro", "elpenhaler",
    # injector / pen platforms occasionally part of the EU trade name
    "solostar", "flextouch", "flexpen", "innolet", "kwikpen",
)
# Centrally authorised products whose device component is integral but whose
# name carries no platform token. Extend as new combos clear CHMP.
DEVICE_BRANDS = {
    "susvimo",   # ranibizumab ocular delivery system (refillable implant)
    "ozurdex",   # dexamethasone intravitreal implant
    "sixmo",     # buprenorphine subcutaneous implant
}


def is_device_combo(name):
    n = str(name or "").lower()
    words = n.replace("®", " ").split()
    if any(tok in words for tok in DEVICE_NAME_TOKENS):
        return True
    return bool(words) and words[0] in DEVICE_BRANDS


def detext(v):
    # EMA spreadsheet cells carry HTML remnants (&nbsp;, &lt;, &gt;, …). Decode
    # them and turn the non-breaking spaces they leave behind into plain spaces,
    # so the app never renders a literal "&nbsp;". Stray Windows-1252 bytes and
    # control characters go too (gate G10 stops a release that carries them scrambled).
    return clean_text(html.unescape(str(v or ""))).replace("\xa0", " ")


def clean(v):
    return detext(v).strip()


def trunc(v, n=320):
    t = " ".join(detext(v).split())
    return (t[:n].rsplit(" ", 1)[0] + "…") if len(t) > n else t


def trunc_lines(v, n):
    """Like trunc(), but one line per paragraph / bullet / heading of the source.

    Section 4.1 states its indications as separate paragraphs, often repeated
    per tablet strength under a "▸ …" line. Flattened to one line, the paediatric
    indication of Eliquis 2.5 mg ran on into the "Adults" heading of the 5 mg
    tablet, and the app's badges mixed the two populations (21.12.2026).
    """
    lines = [" ".join(x.split()) for x in detext(v).splitlines()]
    t = "\n".join(x for x in lines if x)
    return (re.sub(r"\s+\S*$", "", t[:n]) + "…") if len(t) > n else t


def norm_keys(inn, substance):
    keys = set()
    for raw in (inn, substance):
        if not raw:
            continue
        for part in str(raw).lower().replace("/", ";").split(";"):
            p = part.strip()
            if p:
                keys.add(p)
                keys.add(p.split()[0])  # first token (drops salt forms)
    # Sorted, so the build is deterministic (set order varies per Python process).
    return sorted(keys)


wb = openpyxl.load_workbook(SRC, read_only=True)
ws = wb["Medicine"]
rows = list(ws.iter_rows(values_only=True))

# The report is read by column POSITION. If EMA inserts or renames a column,
# every field would shift silently — so refuse to build unless the header row
# still says what each index is expected to say.
EXPECTED_HEADERS = {
    C_CATEGORY: "Category", C_NAME: "Name of medicine", C_EMA_NUMBER: "EMA product number",
    C_STATUS: "Medicine status", C_OPINION_STATUS: "Opinion status",
    C_INN: "International non-proprietary name (INN) / common name", C_SUBSTANCE: "Active substance",
    C_AREA: "Therapeutic area (MeSH)", C_ATC: "ATC code (human)", C_INDICATION: "Therapeutic indication",
    C_ACCELERATED: "Accelerated assessment", C_ATMP: "Advanced therapy", C_BIOSIMILAR: "Biosimilar",
    C_CONDITIONAL: "Conditional approval", C_EXCEPTIONAL: "Exceptional circumstances", C_GENERIC: "Generic",
    C_ORPHAN: "Orphan medicine", C_PRIME: "PRIME: priority medicine",
    C_HOLDER: "Marketing authorisation developer / applicant / holder",
    C_EC_DATE: "European Commission decision date", C_OPINION_DATE: "Opinion adopted date",
    C_APP_WITHDRAWN_DATE: "Withdrawal of application date", C_MA_DATE: "Marketing authorisation date",
    C_REFUSAL_DATE: "Refusal of marketing authorisation date",
    C_MA_ENDED_DATE: "Withdrawal / expiry / revocation / lapse of marketing authorisation date",
    C_SUSPENDED_DATE: "Suspension of marketing authorisation date", C_URL: "Medicine URL",
}
_hdr = rows[8] if len(rows) > 8 else ()
_bad = [(i, exp, (clean(_hdr[i]) if i < len(_hdr) else None)) for i, exp in EXPECTED_HEADERS.items()
        if i >= len(_hdr) or clean(_hdr[i]) != exp]
if _bad:
    raise SystemExit("EMA report layout changed — refusing to build. Column mismatches (index, expected, found): "
                     + "; ".join(f"{i}: {exp!r} vs {found!r}" for i, exp, found in _bad))

generated = fmt_date(rows[0][3]) if len(rows) > 0 else None

by_inn = {}
by_name = {}       # EU brand (lower-case) -> record: product-identity lookups first
inn_products = {}  # INN key -> set of EU product names sharing it (ambiguity)
authorised = []
# EMA occasionally leaves the "Advanced therapy" flag empty on a product that
# plainly is one (Itvisma, June 2026; Tacquell). The WHO INN stems are
# unambiguous: "-cel" = cell therapy, "-vec" = gene-therapy vector. Any INN
# containing such a token counts as an ATMP, so the Advanced-therapy filter
# does not silently miss a CAT product.
ATMP_STEM = re.compile(r"\b[a-z]+(cel|vec)\b", re.I)

# Products whose INN carries no stem (descriptive names) but that are ATMPs.
ATMP_NAMES = {"Tacquell"}   # autologous tumour-infiltrating lymphocytes (TIL)

def looks_like_atmp(*fields):
    return any(ATMP_STEM.search(clean(f) or "") for f in fields)

pipeline = []
# --- ATMP classification -----------------------------------------------------
# EMA's report only carries a yes/no "Advanced therapy" flag. For the CAT
# audience the class matters: gene therapy (in vivo), gene-modified cell therapy
# (ex vivo gene therapy incl. CAR-T), somatic-cell therapy, tissue-engineered
# product. Reviewed assignments first; the WHO INN stems only as a fallback.
ATMP_CLASS = {
    # CAR-T (genetically modified autologous T cells)
    "kymriah": "CAR-T cell therapy (gene-modified T cells)", "yescarta": "CAR-T cell therapy (gene-modified T cells)",
    "tecartus": "CAR-T cell therapy (gene-modified T cells)", "breyanzi": "CAR-T cell therapy (gene-modified T cells)",
    "abecma": "CAR-T cell therapy (gene-modified T cells)", "carvykti": "CAR-T cell therapy (gene-modified T cells)",
    "aucatzyl": "CAR-T cell therapy (gene-modified T cells)",
    # in vivo gene therapy (viral vectors)
    "luxturna": "gene therapy (AAV, in vivo)", "zolgensma": "gene therapy (AAV, in vivo)", "itvisma": "gene therapy (AAV, in vivo, intrathecal)",
    "upstaza": "gene therapy (AAV, in vivo)", "hemgenix": "gene therapy (AAV, in vivo)", "roctavian": "gene therapy (AAV, in vivo)",
    "beqvez": "gene therapy (AAV, in vivo)", "elevidys": "gene therapy (AAV, in vivo)", "glybera": "gene therapy (AAV, in vivo)",
    "imlygic": "oncolytic viral gene therapy (HSV-1)", "adstiladrin": "gene therapy (adenoviral vector, intravesical)",
    "vyjuvek": "gene therapy (HSV-1 vector, topical)",
    # ex vivo gene therapy (gene-modified stem cells / cells)
    "strimvelis": "ex vivo gene therapy (gene-modified CD34+ cells)", "zynteglo": "ex vivo gene therapy (gene-modified CD34+ cells)",
    "skysona": "ex vivo gene therapy (gene-modified CD34+ cells)", "libmeldy": "ex vivo gene therapy (gene-modified CD34+ cells)",
    "casgevy": "ex vivo gene-edited cell therapy (CRISPR/Cas9 CD34+ cells)", "waskyra": "ex vivo gene therapy (gene-modified CD34+ cells)",
    "lumevoq": "gene therapy (AAV, in vivo)",
    # somatic-cell therapy
    "ebvallo": "somatic-cell therapy (allogeneic EBV-specific T cells)", "zalmoxis": "somatic-cell therapy (gene-modified donor T cells)",
    "zemcelpro": "somatic-cell therapy (expanded cord-blood CD34+ cells)", "provenge": "somatic-cell therapy (autologous cellular immunotherapy)",
    "alofisel": "somatic-cell therapy (allogeneic adipose-derived stem cells)", "tacquell": "somatic-cell therapy (autologous tumour-infiltrating lymphocytes)",
    "amtagvi": "somatic-cell therapy (autologous tumour-infiltrating lymphocytes)",
    # tissue-engineered
    "holoclar": "tissue-engineered product (autologous corneal epithelial cells)", "spherox": "tissue-engineered product (autologous chondrocyte spheroids)",
    "maci": "tissue-engineered product (autologous chondrocytes on membrane)", "chondrocelect": "tissue-engineered product (autologous chondrocytes)",
}
def atmp_class(slug, inn):
    if slug in ATMP_CLASS:
        return ATMP_CLASS[slug]
    s = str(inn or "").lower()
    if "cabtagene" in s or "tisagenlecleucel" in s:
        return "CAR-T cell therapy (gene-modified T cells)"
    if re.search(r"\bvec\b|parvovec|firadenovec|geperpavec|laherparepvec", s):
        return "gene therapy (viral vector)"
    if re.search(r"temcel\b", s):
        return "ex vivo gene therapy (gene-modified cells)"
    if re.search(r"\bcel\b|cells", s):
        return "cell therapy"
    return "advanced therapy (class not assigned)"

# Regulatory facts EMA's table does not carry or carries incompletely — each
# with its source. Keep this list short and sourced.
COND_CONVERTED = {           # conditional MA converted to a full MA (EMA overview page)
    "zolgensma": "2022-05-17",
    "carvykti": "2024-04-19",   # conditional MA of 25 May 2022 switched to a standard MA (EMA medicine page)
}
MA_END_DATES = {             # withdrawal date missing in the table (EMA medicine page)
    "zalmoxis": "2019-10-09",
}
# Medicines that are no longer (or never became) authorised: withdrawn, expired,
# lapsed, revoked, suspended, refused, or application withdrawn. Shown on the
# Europe tab's "Withdrawn" view so the history of a product (e.g. Beqvez,
# Elevidys, Zynteglo) is one tap away instead of silently absent.
GONE_STATUSES = {
    "Withdrawn", "Expired", "Lapsed", "Revoked", "Suspended", "Refused",
    "Application withdrawn", "Withdrawn from rolling review",
}
gone = []

# Opinion dates EMA's table gets wrong — each with its source. Applied only
# while the table still carries the wrong value, so an EMA correction wins.
OPINION_DATE_FIX = {           # slug: (value in the table, corrected value)
    # Zokovea: table says 23/06/2026; EMA's own product text and the CHMP
    # meeting highlights of 20-23 July 2026 list it among the July opinions.
    "zokovea": ("2026-06-23", "2026-07-23"),
}


def load_register(path):
    """Union Register decisions: EMA procedure number -> {'d': decision date, 'id': page id}."""
    reg = {}
    if not path or not os.path.exists(path):
        return reg
    try:
        text = open(path, encoding="utf-8", errors="replace").read()
    except OSError:
        return reg
    for m in re.finditer(r'^\{"cat":.*\},?$', text, re.M):
        try:
            r = json.loads(m.group(0).rstrip(","))
        except json.JSONDecodeError:
            continue
        dec = r.get("decision") or {}
        if r.get("cat") != "ch" or not dec.get("ema_num"):
            continue
        if not str(dec.get("type", "")).strip().startswith("Centralised - Authorisation"):
            continue
        key = "/".join(str(dec["ema_num"]).split("/")[:4]).upper()   # EMEA/H/C/006388
        d = fmt_date(dec.get("date"))
        if d and (key not in reg or d < reg[key]["d"]):
            reg[key] = {"d": d, "id": (r.get("name") or {}).get("id", "")}
    return reg


# The register's two complete lists (optional 4th/5th argument): the EU registration
# number of every medicine (`eu`), against which its label is checked.
REG_ACTIVE, REG_INACTIVE = (sys.argv[4:6] + ["", ""])[:2]
register = load_register(REGISTER)
register_hits = []

# The Commission's server is sometimes down for hours ("Server temporarily
# unavailable"). Decisions are never revoked, so the last good set stays valid:
# remember every good download next to the output, and fall back to it when
# today's page has no decisions. Only the NEW decisions of the outage are missed
# (the next good run adds them); the freshness report marks the source STALE.
REGISTER_CACHE = os.path.join(os.path.dirname(os.path.abspath(OUT)), "eu-register-decisions.json")
register_from_cache = False
if register:
    _body = json.dumps({"decisions": dict(sorted(register.items()))}, indent=0, sort_keys=True, ensure_ascii=False) + "\n"
    try:
        _old = open(REGISTER_CACHE, encoding="utf-8").read()
    except OSError:
        _old = ""
    if _body != _old:
        open(REGISTER_CACHE, "w", encoding="utf-8").write(_body)
else:
    try:
        register = json.load(open(REGISTER_CACHE, encoding="utf-8")).get("decisions") or {}
        register_from_cache = bool(register)
    except (OSError, ValueError):
        register = {}

# Full wording + adoption date of each CHMP opinion, from EMA's page of the
# medicine (scripts/build-opinion-indications.py). The table's indication cell
# is an abbreviation that can be broader than the opinion, and its opinion date
# can be missing (Tachymist, 10.12.2026: the date sat in the Commission column).
try:
    with open(os.path.join(os.path.dirname(os.path.abspath(OUT)), "opinion-indications.json"), encoding="utf-8") as _f:
        OPINIONS = json.load(_f)
except (OSError, ValueError):
    OPINIONS = {}
dates_recovered, not_placed = [], []
table_ind = {}     # EMA product number -> wording of EMA's own table

for i, row in enumerate(rows):
    if i <= 8:
        continue
    if clean(row[C_CATEGORY]) != "Human":
        continue
    status = clean(row[C_STATUS])

    ma_date = fmt_date(row[C_MA_DATE])
    op_date = fmt_date(row[C_OPINION_DATE])
    # Some authorised medicines leave the "Marketing authorisation date" column
    # empty but carry a "European Commission decision date" — the EC decision IS
    # the act that grants the centralised MA, so it's the correct authorisation
    # date to show. Without this fallback these drugs (e.g. Lyvdelzi/seladelpar,
    # Zurzuvae/zuranolone, Jeraygo/aprocitentan) vanish from the app entirely.
    if not ma_date:
        ma_date = fmt_date(row[C_EC_DATE])

    base = {
        "n": clean(row[C_NAME]),
        "inn": clean(row[C_INN]) or clean(row[C_SUBSTANCE]),
        "sub": clean(row[C_SUBSTANCE]),
        "area": clean(row[C_AREA]),
        "atc": clean(row[C_ATC]),
        "ind": trunc(row[C_INDICATION], 4000),
        "url": clean(row[C_URL]),
        "atmp": yes(row[C_ATMP]) or looks_like_atmp(row[C_INN], row[C_SUBSTANCE])
                or clean(row[C_NAME]) in ATMP_NAMES,
        "orphan": yes(row[C_ORPHAN]),
        "prime": yes(row[C_PRIME]),
        "cond": yes(row[C_CONDITIONAL]),
        "exc": yes(row[C_EXCEPTIONAL]),
        "acc": yes(row[C_ACCELERATED]),
        "bio": yes(row[C_BIOSIMILAR]),
        "gen": yes(row[C_GENERIC]),
        "dev": is_device_combo(row[C_NAME]),
        "holder": clean(row[C_HOLDER]),
        # EMEA/H/C/006388 — joins the medicine to EMA's EPAR document list
        # (scripts/smpc/ema-feed.mjs: product-information URL + last update)
        "num": "/".join(clean(row[C_EMA_NUMBER]).split("/")[:4]).upper(),
    }
    # Renamed products carry "-previously-<old name>" in the EPAR slug; the whole
    # tail goes (as in smpc/extract-all.mjs), so the fix tables match the PDF slug.
    slug_now = re.sub(r"-previously-.*$", "", clean(row[C_URL]).split("/EPAR/")[1] if "/EPAR/" in clean(row[C_URL]) else "").lower()
    if slug_now in OPINION_DATE_FIX and op_date == OPINION_DATE_FIX[slug_now][0]:
        op_date = OPINION_DATE_FIX[slug_now][1]
    opinion = OPINIONS.get(base["num"]) or {}
    # No opinion date in the table: take it from the opinion itself, never from
    # the Commission-decision column (that would turn an opinion into a decision).
    if status.startswith("Opinion") and not op_date and opinion.get("date") \
            and opinion.get("outcome") == clean(row[C_OPINION_STATUS]).lower():
        op_date = opinion["date"]
        dates_recovered.append(f"{base['n']} ({op_date})")
    if base["atmp"]:
        base["cls"] = atmp_class(slug_now, row[C_INN] or row[C_SUBSTANCE])
    if slug_now in COND_CONVERTED:
        base["cond"] = False
        base["condFull"] = COND_CONVERTED[slug_now]
    # The SmPC (Annex I, section 4.1) is the authoritative wording of the
    # indication; EMA's medicine table lags it or differs (Evkeeza, Rozlytrek,
    # Daybu …). Where an extract exists the record carries the SmPC wording,
    # its retrieval date, and — when EMA's table states other age limits — the
    # table's phrases, so the detail sheet can say that the two sources differ.
    hit = smpc_indication(slug_now)
    table_ind[base["num"]] = base["ind"]
    if hit:
        text41, retrieved = hit
        table_text = base["ind"] or ""
        t_ages, s_ages = age_thresholds(table_text), age_thresholds(text41)
        base["ind"] = trunc_lines(text41, 12000)
        base["indSrc"] = "smpc"
        if retrieved:
            base["indRet"] = retrieved
        # A contradiction is an age limit EMA's table states that the SmPC does
        # not contain; a table that is merely less detailed is not flagged.
        if t_ages and s_ages and not t_ages <= s_ages:
            base["indT"] = age_phrases(table_text)
    elif opinion.get("ind") and status in ("Opinion", "Opinion under re-examination", "Authorised"):
        # No SmPC yet: the CHMP opinion's own wording, not the abbreviated cell.
        base["ind"] = trunc(opinion["ind"], 12000)
        base["indSrc"] = "opinion"
        base["indRet"] = opinion.get("retrieved")

    if status == "Authorised" and ma_date:
        authorised.append({**base, "d": ma_date, "op": op_date})
        # INN index (earliest MA wins) — keeps FDA-tab enrichment working.
        rec = {"d": ma_date, "n": base["n"], "u": base["url"], "b": base["bio"]}
        by_name[base["n"].lower()] = rec
        for k in norm_keys(row[C_INN], row[C_SUBSTANCE]):
            inn_products.setdefault(k, set()).add(base["n"])
            if k not in by_inn or ma_date < by_inn[k]["d"]:
                by_inn[k] = dict(rec)   # own copy per key: the ambiguity count "k" below is per key

    elif status in ("Opinion", "Opinion under re-examination") and op_date:
        outcome = clean(row[C_OPINION_STATUS]).lower()
        if outcome == "negative":
            # A negative CHMP opinion (recommendation to refuse) is NOT a pending
            # authorisation. Show it with the no-longer/never-authorised records.
            gone.append({**base, "st": "Negative CHMP opinion" + (" (re-examination)" if status != "Opinion" else ""), "e": op_date, "op": op_date})
        else:
            # The Commission may already have granted the MA while EMA's table
            # still says "Opinion" — the Union Register is the binding record.
            ema_no = "/".join(clean(row[C_EMA_NUMBER]).split("/")[:4]).upper()
            hit = register.get(ema_no) if outcome == "positive" else None
            if hit and hit["d"] >= op_date:
                authorised.append({**base, "d": hit["d"], "op": op_date, "ec": "register"})
                register_hits.append(f"{base['n']} ({ema_no}) authorised {hit['d']}")
                rec = {"d": hit["d"], "n": base["n"], "u": base["url"], "b": base["bio"]}
                by_name[base["n"].lower()] = rec
                for k in norm_keys(row[C_INN], row[C_SUBSTANCE]):
                    inn_products.setdefault(k, set()).add(base["n"])
                    if k not in by_inn or hit["d"] < by_inn[k]["d"]:
                        by_inn[k] = dict(rec)
                continue
            # Positive CHMP opinion adopted, MA not yet granted: EC decision is the
            # single most useful "MA expected very soon" signal for an EU user.
            # An unrecorded outcome stays unknown (no expected date is derived).
            pipeline.append({**base, "op": op_date, "reexam": status != "Opinion", "outcome": "positive" if outcome == "positive" else "unknown"})

    elif status in GONE_STATUSES:
        if status == "Refused":
            ev = fmt_date(row[C_REFUSAL_DATE])
        elif status in ("Application withdrawn", "Withdrawn from rolling review"):
            ev = fmt_date(row[C_APP_WITHDRAWN_DATE])
        elif status == "Suspended":
            ev = fmt_date(row[C_SUSPENDED_DATE]) or fmt_date(row[C_MA_ENDED_DATE])
        else:
            ev = fmt_date(row[C_MA_ENDED_DATE])
        # EMA sometimes leaves the withdrawal column empty (e.g. Zalmoxis,
        # Skysona). The latest European Commission decision date is then the
        # best available signal for when the MA ended — but only if it is not
        # before the authorisation itself. Never fall back to the CHMP opinion
        # date: that always precedes the MA and would read as nonsense.
        approx = False
        if slug_now in MA_END_DATES:
            ev = MA_END_DATES[slug_now]
        # Guard against a recorded end date that precedes the authorisation
        # (data-entry slips in the EMA table, e.g. Xevudy): treat as missing.
        if ev and ma_date and ev < ma_date:
            ev = ""
        if not ev:
            ec = fmt_date(row[C_EC_DATE])
            if ec and (not ma_date or ec >= ma_date):
                ev, approx = ec, True
        item = {**base, "st": status, "e": ev or ""}
        if approx:
            item["ex"] = True
        # A refused application never had an MA; EMA sometimes stores the
        # refusal decision date in the MA-date column, so don't show it as one.
        # A refused or withdrawn application never had an MA; EMA sometimes
        # stores other decision dates in the MA-date column for these rows, so
        # don't present them as an authorisation.
        if ma_date and status not in ("Refused", "Application withdrawn", "Withdrawn from rolling review"):
            item["d"] = ma_date
        if op_date:
            item["op"] = op_date
        gone.append(item)

    # A row that reached no list is named in the build output and the ledger;
    # source-freshness.py finds the same gap independently from the EMA table.
    else:
        not_placed.append(f"{base['n']} ({base['num']}, {status or 'no status'})")

# EU registration number of each authorisation, and refusal of label texts that
# belong to another one (smpc/eu_registration.py; Aumseqa, 28.12.2026).
def _json(name):
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(OUT)), name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


_before = _json(os.path.basename(OUT))
_active, _inactive = eu_registration.load_list(REG_ACTIVE), eu_registration.load_list(REG_INACTIVE)
if len(_active) < 1000 or len(_inactive) < 300:     # outage page or truncated download: keep the known numbers
    _active, _inactive = [], []
numbered = eu_registration.assign(authorised, gone, _active, _inactive, register,
                                  {r.get("num"): r["eu"] for k in ("authorised", "gone") for r in _before.get(k) or [] if r.get("eu")})
ended_n, ended_open = eu_registration.flag_ended(authorised, _active, _inactive,
                                                   {r.get("num"): r["rw"] for r in _before.get("authorised") or [] if r.get("rw")})
_twice, _ledger = eu_registration.reissued({"authorised": authorised, "gone": gone}), _json("label-fingerprints.json")
wrong_label = []
for m in authorised:
    slug = re.sub(r"-previously-.*$", "", m["url"].split("/EPAR/")[-1]).lower()
    if m.get("indSrc") != "smpc":
        continue
    state, why = eu_registration.judge_extract(m, SMPC_DIR, slug, _ledger, _twice)
    if state in eu_registration.BAD:
        # Not this authorisation's text: the opinion's wording, else the table's.
        opinion = OPINIONS.get(m["num"]) or {}
        m.pop("indT", None), m.pop("indRet", None), m.pop("indSrc")
        m["ind"] = trunc(opinion["ind"], 12000) if opinion.get("ind") else table_ind.get(m["num"], "")
        if opinion.get("ind"):
            m.update(indSrc="opinion", indRet=opinion.get("retrieved"))
        wrong_label.append(f"{m['n']} ({why})")

authorised.sort(key=lambda r: r["d"], reverse=True)
pipeline.sort(key=lambda r: r["op"], reverse=True)
gone.sort(key=lambda r: r["e"] or "", reverse=True)

# Mark INN keys shared by several EU products: a substance-level match must never
# be presented as a specific product's authorisation (Itvisma vs Zolgensma).
for k, rec in by_inn.items():
    n = len(inn_products.get(k, ()))
    if n > 1:
        rec["k"] = n
# First-seen dates: the day DrugRadar first imported each record, kept across
# daily rebuilds. "New since your last visit" uses this, not the regulatory
# date, so a late import still shows as new. Records seen before this field
# existed are floored to their own regulatory date.
def _key(kind, r):
    return f"{kind}|{r['n']}|{r.get('d') or r.get('op') or r.get('e') or ''}"
prev_fs = {}
try:
    with open(OUT) as _f:
        _prev = json.load(_f)
    for kind, lst in (("a", _prev.get("authorised", [])), ("p", _prev.get("pipeline", [])), ("g", _prev.get("gone", []))):
        for r in lst:
            if r.get("fs"):
                prev_fs[_key(kind, r)] = r["fs"]
except Exception:
    pass
today = datetime.date.today().isoformat()
for kind, lst in (("a", authorised), ("p", pipeline), ("g", gone)):
    for r in lst:
        k = _key(kind, r)
        floor = r.get("d") or r.get("op") or r.get("e") or today
        r["fs"] = prev_fs.get(k) or (today if prev_fs else floor)

out = {
    "generated": generated,
    "byName": by_name,
    "byInn": by_inn,
    "authorised": authorised,
    "pipeline": pipeline,
    "gone": gone,
}

with open(OUT, "w") as f:
    json.dump(out, f, separators=(",", ":"), ensure_ascii=False)


# Provenance of this build's raw inputs, picked up by scripts/copy-data.mjs and
# published in release.json (gitignored: it changes with every download).
def _src(path, url):
    if not path or not os.path.exists(path):
        return None
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    mtime = datetime.datetime.fromtimestamp(os.path.getmtime(path), datetime.timezone.utc)
    return {"url": url, "sha256": h.hexdigest(), "bytes": os.path.getsize(path), "retrievedAt": mtime.isoformat(timespec="seconds")}


with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".sources.json"), "w") as f:
    json.dump({
        "parser": PARSER_VERSION,
        "builtAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "emaReportGenerated": generated,
        "emaXlsx": _src(SRC, EMA_XLSX_URL),
        "euRegister": _src(REGISTER, EU_REGISTER_URL),
        "euRegisterDecisions": len(register),
        "euRegisterFromCache": register_from_cache,
    }, f, indent=1)

print(
    f"generated {generated} | authorised {len(authorised)} | "
    f"pipeline {len(pipeline)} | gone {len(gone)} | inn keys {len(by_inn)} | "
    f"ATMP {sum(1 for r in authorised if r['atmp'])} authorised + "
    f"{sum(1 for r in pipeline if r['atmp'])} pending | "
    f"drug+device {sum(1 for r in authorised if r['dev'])} authorised + "
    f"{sum(1 for r in pipeline if r['dev'])} pending | "
    f"Union Register: {len(register)} authorisation decisions"
    + (f", applied to {len(register_hits)} pending: " + "; ".join(register_hits) if register_hits else
       (" (register not available — pending list unverified)" if not register else
        " (register unavailable today — decisions of the last good download)" if register_from_cache else ""))
)
print(f"EU registration numbers: {numbered} of {len(authorised)} authorised medicines"
      + ("" if _active else " (register lists not available — numbers of earlier builds)"))
print(f"Authorised in EMA's table, ended in the Union Register: {ended_n}"
      + (f" (not confirmed on the register's page: {'; '.join(ended_open)})" if ended_open else ""))
if wrong_label:
    print("WARN: label text refused, not this authorisation's document: " + "; ".join(wrong_label))
if dates_recovered:
    print("opinion date missing in EMA's table, taken from the opinion page: " + "; ".join(dates_recovered))
if not_placed:
    print("WARN: in EMA's table but in no list of the app: " + "; ".join(not_placed))
