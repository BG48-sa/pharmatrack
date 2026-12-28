"""Which EU marketing authorisation does a stored SmPC belong to?

WHY THIS EXISTS (28.12.2026)
  Aumseqa was revoked (EU/1/25/2006, EMEA/H/C/006069) and authorised again under
  a new number (EU/1/26/2093, EMEA/H/C/007167, Commission decision of 21.12.2026).
  EMA kept serving the revoked product's PDF under the same address, stamped
  "Medicinal product no longer authorised". Brand, address, hash and download date
  were all fine, so the text was ingested and marked LABEL_VERIFIED. What binds a
  document to an authorisation is the number printed in section 8 of the SmPC.

THE EXPECTED NUMBER (`eu` on the records of ema-medicines.json, "EU/1/26/2093")
  comes from the Union Register's two complete lists (reg_hum_act.htm = active,
  reg_hum_nact.htm = no longer active), one download each:
    1. by EMA product number, through the register's recent decisions (page id);
    2. the number an earlier build found for the same EMA product number — it never
       changes (a re-authorised medicine has a new product number), so a name the
       register rewrites cannot move it;
    3. by product name (also the "previously …" name), when exactly one entry fits.
  No match = no `eu` = "cannot be checked": counted, never a failure by itself.

THE NUMBER IN THE LABEL
  extract-all.mjs records it (`euNumbers`). For older extracts label-fingerprints.json
  → `registration` holds it, bound to the fingerprint of the text it was read from.

judge() is mirrored in registration.mjs (extraction); both run the cases of
tests/fixtures/smpc/registration-cases.json. Only python3 stdlib.
"""
import collections
import json
import os
import re
import unicodedata
import urllib.request

# judge() → states a label must not have: each needs evidence AGAINST the label;
# missing evidence never condemns one. The other two are 'match' and
# 'unknown' (not checkable: number not recorded or not known).
BAD = ('mismatch', 'watermark', 'predates', 'nonumber')

_WATERMARK = 'medicinalproductnolongerauthorised'
_WATERMARK_LINE = re.compile(r'medicinal\s+product\s+no\s+longer\s+authori[sz]ed', re.I)
WATERMARK_MIN = 14    # letters; 28.12.2026: genuine labels reach 8, stamped ones 27-34
_WATERMARK_GAP = 12


def watermark_run(text):
    """Letters of EMA's diagonal stamp found as stray fragments in document order.

    pdftotext scatters the stamp as "d / ise / or / th / au / er / ng / lo / o /
    tn / uc / od / pr / al …" at the edges of lines: read backwards, the pieces
    join up to the phrase. Returns the longest such run (99 for the plain phrase).
    """
    if _WATERMARK_LINE.search(text or ''):
        return 99
    ends, best, i = {}, 0, 0          # ends: start position in the phrase -> (letters, index)
    for line in (text or '').split('\n'):
        w = line.split()
        for x in ((w[0],) if len(w) == 1 else (w[0], w[-1]) if w else ()):
            x = x.lower()
            if len(x) > 5 or x not in _WATERMARK:
                continue
            i += 1
            new = {}
            p = _WATERMARK.find(x)
            while p >= 0:
                prev = ends.get(p + len(x))
                n = len(x) + (prev[0] if prev and i - prev[1] <= _WATERMARK_GAP else 0)
                new[p] = (n, i)
                best = max(best, n)
                p = _WATERMARK.find(x, p + 1)
            ends.update(new)
    return best


def serial(number):
    """'EU/1/04/0299/001' -> 299. The running number alone identifies an authorisation
    (EMA's texts contain misprinted years); None when it is not such a number."""
    m = re.match(r'EU/1/\d{2}/(\d{3,4})(?!\d)', str(number or ''))
    return int(m.group(1)) if m else None


def name_key(name):
    s = unicodedata.normalize('NFKD', str(name or '')).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]', '', re.sub(r'\((?:previously|in italy)[^)]*\)+', '', s))


def name_keys(name):
    """Keys to try: the full name first, then the former name in "(previously …)"."""
    keys = [name_key(name)]
    m = re.search(r'\(previously\s+(.+)\)\s*$', str(name or ''), re.I)
    return keys + ([name_key(m.group(1))] if m else [])


def reissued(ema):
    """EMA product numbers of authorised medicines whose name also belongs to an
    authorisation that ended — where a document of the wrong one can turn up."""
    ended = collections.defaultdict(set)
    for g in ema.get('gone') or []:
        if g.get('d'):
            ended[name_key(g.get('n'))].add(g.get('num'))
    return {m.get('num') for m in ema.get('authorised') or [] if ended.get(name_key(m.get('n')), set()) - {m.get('num')}}


def recorded_numbers(doc, entry=None, sha=None):
    """Numbers read from the label's own text; None when nobody recorded them."""
    if isinstance(doc.get('euNumbers'), list):
        return doc['euNumbers']
    if isinstance(entry, dict) and entry.get('eu') and sha and entry.get('sha') == sha:
        return entry['eu']
    return None


def label_text(doc):
    return '\n'.join(str(s.get('text') or '') for s in (doc.get('sections') or {}).values() if isinstance(s, dict))


def judge(med, doc, numbers, is_reissued=False):
    """(state, reason) — does this label belong to this authorisation?"""
    if watermark_run(label_text(doc)) >= WATERMARK_MIN:
        return 'watermark', 'the document is stamped "Medicinal product no longer authorised"'
    want = med.get('eu')
    if numbers and serial(want) is not None:
        if serial(want) in {serial(n) for n in numbers}:
            return 'match', ''
        return 'mismatch', f'section 8 names {", ".join(numbers)}, this authorisation is {want}'
    dated = max(str(doc.get('emaUpdated') or '')[:10], str(doc.get('sourceModified') or '')[:10])
    if is_reissued and not numbers and not dated:
        dated = str(doc.get('retrieved') or '')[:10]      # fetched before this authorisation existed: the ended one's text
    if dated and med.get('d') and dated < med['d']:
        return 'predates', f'the document is of {dated}, the authorisation of {med["d"]}'
    if numbers is not None and not numbers and want:
        return 'nonumber', f'no EU number in the document, this authorisation is {want}'
    return 'unknown', ''


def judge_extract(med, directory, slug, ledger, twice):
    """judge() for smpc-data/<slug>.json; ledger = label-fingerprints.json, twice = reissued()."""
    try:
        with open(os.path.join(directory, f'{slug}.json'), encoding='utf-8') as f:
            doc = json.load(f)
    except (OSError, ValueError):
        return 'unknown', 'no extract'
    fp = (ledger.get('smpc') or {}).get(slug) or {}
    sha = doc.get('sourceSha') or (fp.get('sha') if fp.get('retrieved') == doc.get('retrieved') else None)
    numbers = recorded_numbers(doc, (ledger.get('registration') or {}).get(slug), sha)
    return judge(med, doc, numbers, med.get('num') in twice)


# ------------------------------------------------------------- Union Register lists
def load_list(path):
    """Records of reg_hum_act.htm / reg_hum_nact.htm; [] when missing or an outage page."""
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            text = f.read()
    except (OSError, TypeError):
        return []
    out = []
    for line in text.splitlines():
        if not line.startswith('{"eu_num":'):
            continue
        try:
            r = json.loads(line.strip().rstrip(','), strict=False)     # some indications carry raw control characters
        except ValueError:
            continue
        num = (r.get('eu_num') or {}).get('display')
        if serial(num) is not None:
            out.append({'eu': num, 'name': r.get('name') or ''})
    return out


def assign(authorised, gone, active, inactive, decisions, previous):
    """Write `eu` onto the records; returns how many authorised ones have it.
    decisions: {EMA product number: {'id': register page id}}; previous: {product number: eu}."""
    by_serial = {serial(r['eu']): r['eu'] for r in active + inactive}

    def index(rows):
        d = collections.defaultdict(set)
        for r in rows:
            d[name_key(r['name'])].add(r['eu'])
        return d
    act, nact = index(active), index(inactive)
    names = collections.Counter(name_key(m.get('n')) for m in authorised + [g for g in gone if g.get('d')])

    def by_name(m, lists):
        for idx in lists:
            for k in name_keys(m.get('n')):
                if len(idx.get(k, ())) == 1:
                    return next(iter(idx[k]))
        return None
    for m in authorised + gone:
        m.pop('eu', None)
    for m in authorised:
        page = str((decisions.get(m.get('num')) or {}).get('id') or '')
        # The register can list a medicine as inactive that EMA's table still calls
        # authorised; its number is used only while no other record has the name.
        lists = (act, nact) if names[name_key(m.get('n'))] == 1 else (act,)
        eu = (by_serial.get(int(page)) if page.isdigit() else None) or previous.get(m.get('num')) or by_name(m, lists)
        if eu:
            m['eu'] = eu
    # One number, one authorisation: a number two records claim proves nothing.
    claimed = collections.Counter(m['eu'] for m in authorised if m.get('eu'))
    for m in authorised:
        if claimed.get(m.get('eu'), 0) > 1:
            del m['eu']
    for g in gone:
        eu = g.get('d') and (previous.get(g.get('num')) or by_name(g, (nact,)))
        if eu and not claimed.get(eu):
            g['eu'] = eu
    return sum(1 for m in authorised if m.get('eu'))


# ------------------------------------- authorisations the register says have ended
# EMA's medicine table can call a medicine "Authorised" years after the Commission
# withdrew it (28.12.2026: 21 of 1,583, the oldest from 2019). The app keeps them in
# EMA's list and adds what the register says: `rw` = {st, d, dec?, id}.
PAGE_URL = 'https://ec.europa.eu/health/documents/community-register/html/h%s.htm'
ENDED_MAX = 60     # more than this at once is a fault of ours or of the download


def fetch_page(serial_no):
    try:
        req = urllib.request.Request(PAGE_URL % serial_no, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read().decode('utf-8', 'replace')
    except OSError:
        return ''


def _product_number(num):
    m = re.match(r'EMEA/H/C/0*(\d+)', str(num or ''))      # the register also writes EMEA/H/C/315
    return m.group(1) if m else None


def ended(page, num):
    """{'st', 'd', 'dec'?} from a medicine's register page, or None unless the page is that
    of EMA product number `num` and gives it an ended status with a date."""
    def rows(var):
        m = re.search(var + r' = (\[.*?\]);\s*\n', page or '', re.S)
        try:
            return json.loads(m.group(1), strict=False) if m else []
        except ValueError:
            return []
    status = next(((r.get('meta') or {}).get('status_name') for r in rows('dataSet_product_information') if r.get('type') == 'name'), '')
    procedures = rows('dataSet_proc')
    if not status or status == 'ACTIVE' or _product_number(num) not in {_product_number(p.get('ema_number')) for p in procedures} - {None}:
        return None
    ends = [p for p in procedures if re.search(r'withdrawal|revocation|expir|sunset|non-renewal', str(p.get('type')), re.I)]
    if not ends:
        return None
    last = max(ends, key=lambda p: str((p.get('decision') or {}).get('date') or p.get('closed') or ''))
    dec = last.get('decision') or {}
    out = {'st': status.capitalize(), 'd': dec.get('date') or last.get('closed')}
    if dec.get('date') and dec.get('number'):
        out['dec'] = 'C' + dec['number']
    return out if re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(out['d'] or '')) else None


def flag_ended(authorised, active, inactive, previous, fetch=fetch_page):
    """Write `rw` onto authorised records that the register lists as no longer active.
    previous: {product number: rw} of the last build — only new cases are fetched, and it
    stands in while the register is unavailable. Returns (flagged, unconfirmed names)."""
    act, nact = {serial(r['eu']) for r in active}, {serial(r['eu']) for r in inactive}
    names = collections.defaultdict(set)
    for r in inactive:
        names[name_key(r['name'])].add(serial(r['eu']))
    found, unconfirmed = {}, []
    for m in authorised:
        m.pop('rw', None)
        s = serial(m.get('eu'))
        # Without a number (names that swapped) the page's product number decides.
        tries = [s] if s else sorted({x for k in name_keys(m.get('n')) for x in names.get(k, ())})
        tries = [x for x in tries if x in nact and x not in act]
        old = previous.get(m.get('num'))
        if old and (not inactive or old.get('id') in tries):
            found[m['num']] = old
            continue
        for x in tries:
            hit = ended(fetch(x), m.get('num'))
            if hit:
                found[m['num']] = {**hit, 'id': x}
                break
        else:
            if s and tries:
                unconfirmed.append(m['n'])
    if len(found) > ENDED_MAX:
        return 0, [f'{len(found)} at once: none flagged']
    for m in authorised:
        if m.get('num') in found:
            m['rw'] = found[m['num']]
    return len(found), unconfirmed
