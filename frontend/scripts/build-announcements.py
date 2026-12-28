#!/usr/bin/env python3
"""Build announcements.json — FDA approvals that are ANNOUNCED but may not yet
be queryable in openFDA (whose datasets refresh on a ~weekly cycle).

Why these sources: fda.gov itself is Akamai-protected and rejects plain HTTP
clients, so the press releases are read through feeds that mirror them:
  1. Google News RSS restricted to site:fda.gov — surfaces the FDA's own
     press releases (titles verbatim, links via news.google.com redirect).
  2. Drugs.com "New Drug Approvals" feed — THIRD-PARTY news (manufacturer
     announcements re-published by Drugs.com, not the FDA) whose titles usually
     carry "Brand (generic)" names. The app labels these items as third-party.

Google News names the publisher at the end of each title. Until December 2026
that was "- fda.gov"; it is now "- U.S. Food and Drug Administration (.gov)".
The old suffix test silently dropped every FDA item from about mid-November
2026, so the feed became Drugs.com-only. FDA items are now recognised by the
item's <source url="…fda.gov"> element OR either suffix.

Drug names: headline heuristics (parentheses, INN suffixes) PLUS a dictionary of
names DrugRadar already knows (EU and US catalogues, US labels, Novel list) — a
brand found in the headline also brings its INN ("Ozempic" → semaglutide), so a
search for either finds the announcement. Generic English words that happen to
end like an INN ("peptide", "nucleotide") are never names.

A name is borrowed for an FDA headline that names no drug only when the match is
beyond doubt (name_unnamed); otherwise the item stays unnamed. On 17.12.2026 FDA's
obesity item (Glemway) was tagged Erzofri, a schizophrenia drug, because both
headlines contained the word "maintenance". Names read on FDA's own page go into
CONFIRMED_NAMES.

Output (frontend/announcements.json):
  { "generated": "YYYY-MM-DD",
    "items": [ { "title": str, "url": str, "date": "YYYY-MM-DD",
                 "source": "FDA" | "Drugs.com", "names": [str, ...],
                 "namesFrom": "Drugs.com" | "FDA page"  # only when FDA's headline named no drug } ] }

Items older than MAX_AGE_DAYS are dropped; newest first; capped at MAX_ITEMS.
Only python3 stdlib. Usage: build-announcements.py [outfile]
"""
import json
import re
import sys
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

MAX_AGE_DAYS = 60
MAX_ITEMS = 25
UA = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"}

GOOGLE_FEEDS = [
    # FDA's own press releases about drug approvals, via Google News.
    'https://news.google.com/rss/search?q=site:fda.gov+%22FDA+Approves%22+when:60d&hl=en-US&gl=US&ceid=US:en',
    'https://news.google.com/rss/search?q=site:fda.gov+%22accelerated+approval%22+when:60d&hl=en-US&gl=US&ceid=US:en',
]
DRUGSCOM_FEED = 'https://www.drugs.com/feeds/new_drug_approvals.xml'

# Tokens that look like drug names but aren't. Compared lowercase.
NAME_STOPWORDS = {
    'fda', 'us', 'u.s.', 'covid', 'hiv', 'ema', 'eu', 'the', 'and', 'or',
    'update', 'updated', 'new', 'first', 'gene', 'therapy', 'chemotherapy',
    # English / class words with an INN-like ending (3.12.2026: "Ozempic Pill,
    # the Only Oral GLP-1 Peptide" was tagged only "peptide")
    'peptide', 'peptides', 'polypeptide', 'nucleotide', 'oligonucleotide',
    'oligonucleotides', 'statin', 'statins', 'insulin', 'vaccine', 'antibody',
    'pill', 'tablet', 'injection', 'dose', 'higher', 'oral', 'adults', 'patients',
    'syndrome', 'disease', 'disorder', 'cancer', 'tumor', 'tumors', 'lymphoma',
    # First words of vaccine, salt and cell-product names in the catalogues that are
    # diseases or plain words ("Recurrent Respiratory Papillomatosis" was tagged
    # "respiratory", from the respiratory syncytial virus vaccines)
    'respiratory', 'hepatitis', 'herpes', 'influenza', 'dengue', 'cholera', 'diphtheria', 'pertussis', 'rabies',
    'smallpox', 'chikungunya', 'tick-borne', 'varicella', 'measles', 'rotavirus', 'papillomavirus', 'coronavirus',
    'meningococcal', 'pneumococcal', 'haemophilus', 'mycobacterium', 'japanese', 'pandemic', 'zoonotic', 'trivalent',
    'quadrivalent', 'concentrate', 'autologous', 'allogeneic', 'human', 'chloride', 'trisodium', 'dimethyl', 'ferric', 'nitric',
    # Second words of cell & gene therapy names: shared by a whole class, so the
    # tag "autoleucel" tied Zenddmya's headline to Carvykti, Kymriah …
    'autoleucel', 'autotemcel', 'ciloleucel', 'maraleucel', 'vicleucel', 'parvovec',
}

# FDA headlines without a drug name whose medicine was read on FDA's own page.
# Key = headline, letters and digits only. (names, label, FDA page, day read)
CONFIRMED_NAMES = {
    'fdaapprovesnewfixeddosecombinationtherapyforweightreductionandlongtermmaintenance': (
        ['cagrilintide', 'glemway', 'semaglutide'], 'Glemway (semaglutide and cagrilintide)',
        'https://www.fda.gov/drugs/news-events-human-drugs/fda-approves-new-fixed-dose-combination-therapy-weight-reduction-and-long-term-maintenance', '2026-12-28'),
    'fdaapprovesneworalglp1treatmentfortype2diabetesmellitus': (
        ['foundayo', 'orforglipron'], 'Foundayo (orforglipron)',
        'https://www.fda.gov/drugs/news-events-human-drugs/fda-approves-new-oral-glp-1-treatment-type-2-diabetes-mellitus', '2026-12-28'),
}

# Salt words: "sodium dichloroacetate" is named by its second word.
SALT_WORDS = {'sodium', 'potassium', 'calcium', 'magnesium', 'lithium'}
NAME_STOPWORDS |= SALT_WORDS

# Publisher suffixes Google News appends to FDA's own pages.
FDA_SUFFIX = re.compile(r'\s*-\s*(fda\.gov|U\.S\. Food and Drug Administration(\s*\(\.gov\))?)\s*$', re.I)

FRONTEND = Path(__file__).resolve().parent.parent


def known_names(root: Path = FRONTEND) -> dict[str, set[str]]:
    """Drug names DrugRadar already knows, lowercase single words → the names to
    tag when the word appears in a headline (itself + the INN of a brand).
    Missing / unreadable files are skipped: the heuristics still work alone."""
    out: dict[str, set[str]] = {}

    def load(name):
        try:
            return json.loads((root / name).read_text(encoding='utf-8'))
        except Exception:  # noqa: BLE001
            return None

    def add(brand: str | None, inn: str | None) -> None:
        b = (brand or '').strip().lower()
        i = (inn or '').strip().lower()
        i_word = next((w for w in i.split() if w not in SALT_WORDS), '')
        i_ok = bool(re.fullmatch(r'[a-z][a-z\-]{5,}', i_word)) and i_word not in NAME_STOPWORDS
        if re.fullmatch(r'[a-z][a-z\-]{3,}', b) and b not in NAME_STOPWORDS:
            out.setdefault(b, {b}).update({i_word} if i_ok else set())
        if i_ok:
            out.setdefault(i_word, {i_word})

    for c in (load('cgt-products.json') or {}).values():
        add(c.get('n'), c.get('g'))
    for d in ((load('uspi-index.json') or {}).get('drugs') or {}).values():
        add(d.get('brand'), d.get('inn') or d.get('usGeneric'))
    for m in (load('ema-medicines.json') or {}).get('authorised') or []:
        add(m.get('n'), m.get('inn') or m.get('sub'))
    for it in (load('us-recent.json') or {}).get('items') or []:
        for p in it.get('products') or []:
            ings = p.get('active_ingredients') or []
            add(p.get('brand_name'), ings[0].get('name') if len(ings) == 1 else None)
    for year in (load('novel-approvals.json') or {}).values():
        for r in year if isinstance(year, list) else []:
            add(r.get('brandName'), r.get('genericName'))
    return out


def fetch(url: str) -> ET.Element | None:
    try:
        raw = urllib.request.urlopen(
            urllib.request.Request(url, headers=UA), timeout=25).read()
        return ET.fromstring(raw)
    except Exception as e:  # noqa: BLE001 — a dead feed must not kill the build
        print(f'[announcements] WARN: {url.split("?")[0]} failed: {type(e).__name__}', file=sys.stderr)
        return None


def parse_date(item: ET.Element) -> str | None:
    txt = item.findtext('pubDate') or ''
    try:
        return parsedate_to_datetime(txt).astimezone(timezone.utc).strftime('%Y-%m-%d')
    except Exception:  # noqa: BLE001
        return None


def extract_names(title: str, known: dict[str, set[str]] | None = None) -> list[str]:
    """Pull probable drug names out of a headline: 'Rasonque (daraxonrasib)'
    yields both words; a known brand anywhere in the title ('Genentech’s
    Gazyva for …') yields itself and its INN. Empty is fine (title still shown)."""
    names: list[str] = []
    for word in re.findall(r"[A-Za-z][A-Za-z\-]{3,}", title):
        hit = (known or {}).get(word.lower())
        if hit:
            names.extend(hit)
    for inner in re.findall(r'\(([A-Za-z][A-Za-z \-]{2,60})\)', title):
        for word in re.split(r'[ /]+and[ /]+|[,/]| with ', inner):
            word = re.sub(rf"^({'|'.join(sorted(SALT_WORDS))}) ", '', word.strip().strip('-'), flags=re.I)
            if not re.fullmatch(r'[A-Za-z][A-Za-z\-]{3,}', word):
                continue
            if word.lower() in NAME_STOPWORDS or word.isupper():
                continue
            names.append(word.lower())
    # Brand name directly before "(substance" — not "Muscular Atrophy (SMA)".
    for brand in re.findall(r'([A-Z][A-Za-z\-]{3,})\s*\((?=[a-z])', title):
        if brand.lower() not in NAME_STOPWORDS:
            names.append(brand.lower())
    # "CBER Statement on FDA Approval of Zenddmya for …": brand, no parentheses.
    for brand in re.findall(r'^CBER Statement on FDA Approval of ([A-Z][A-Za-z\-]{3,}) for\b', title):
        if brand.lower() not in NAME_STOPWORDS:
            names.append(brand.lower())
    # Bare generic names (no parentheses), recognized by INN-style suffixes —
    # e.g. "FDA approves zanidatamab-hrii and tislelizumab-jsgr for …".
    inn_suffix = re.compile(
        r'^[a-z]{2,}(?:mab|nib|sib|tinib|ciclib|parib|rasib|degib|denib|'
        r'zumab|limab|tug|tide|gene|vec|cel|stat|prazan|gliflozin|glutide|'
        r'sertib|lisib|metinib|fenib|zomib|xaban|siran|rsen)(?:-[a-z]{4})?$')
    for word in re.findall(r"[A-Za-z][A-Za-z\-]{6,}", title):
        w = word.lower()
        if inn_suffix.match(w) and w not in NAME_STOPWORDS:
            names.append(w)
            if '-' in w:
                names.append(w.split('-')[0])  # match searches without the 4-letter tail
    return sorted(set(names))


# Words that say nothing about WHICH approval a headline is about.
GENERIC_WORDS = {
    'approves', 'approved', 'approval', 'grants', 'granted', 'accelerated', 'first', 'treatment', 'treatments',
    'therapy', 'adults', 'adult', 'patients', 'children', 'adolescents', 'pediatric', 'years', 'older', 'with',
    'from', 'following', 'after', 'reduce', 'severe', 'chronic', 'disease', 'diseases', 'disorder', 'condition',
    'syndrome', 'deficiency', 'cancer', 'cancers', 'lymphoma', 'leukemia', 'tumor', 'tumors', 'advanced',
    'metastatic', 'relapsed', 'refractory', 'certain', 'type', 'oral', 'injection', 'tablets', 'capsules',
    'solution', 'once', 'daily', 'weekly', 'option', 'generic', 'biosimilar', 'interchangeable', 'drug', 'medicine',
    'indication', 'indications', 'expanded', 'expands', 'announces', 'receives', 'common', 'most', 'form', 'rare',
    'locally', 'applied', 'associated', 'related', 'primary', 'cell', 'active', 'moderate',
}


def topic_words(title: str) -> set[str]:
    t = unicodedata.normalize('NFD', title.lower())
    t = ''.join(c for c in t if not unicodedata.combining(c))
    t = re.sub(r"[’']s\b", '', t)
    return {w for w in re.findall(r'[a-z][a-z0-9]{3,}', t) if w not in GENERIC_WORDS}


def readable_name(title: str, names: list[str]) -> str:
    """'Khondaya (ianalumab-bdux)' out of a headline, or '' when it has no
    'Brand (substance)' whose brand is one of the extracted names."""
    for m in re.finditer(r'([A-Z][\w-]+)\s*\(([a-z][^()]{3,60})\)', title):
        if m.group(1).lower() in names:
            return f'{m.group(1)} ({m.group(2).strip()})'
    return ''


def indication(title: str) -> str:
    """What the medicine is FOR: the headline after its first " for " / " to treat "."""
    m = re.search(r'\b(?:for(?: the treatment of)?|to (?:treat|reduce|help prevent))\b(.*)', title, re.I)
    return m.group(1) if m else ''


def headline_key(title: str) -> str:
    return re.sub(r'[^a-z0-9]', '', title.lower())


def name_unnamed(items: list[dict], max_days: int = 4) -> None:
    """FDA's own headlines often leave the drug out ("FDA Approves First
    Treatment for Primary Pyruvate Dehydrogenase Complex Deficiency"), so a
    search for Kindosys missed FDA's item and the gap check could not see the
    approval. Name it from CONFIRMED_NAMES, or borrow the names of the Drugs.com
    headline about the same event. Same event = at most 4 days apart AND
      • three shared topic words, or
      • one long word no other headline of the feed uses, which stands in the
        indication of BOTH headlines and is at least half of what FDA's
        indication says ("Sjögren's"; not "maintenance" in "weight reduction
        and long-term maintenance") —
    AND no other headline of those days shares as many topic words. Anything
    less is left unnamed: no tag is better than another medicine's name."""
    uses: dict[str, int] = {}
    for it in items:
        for w in topic_words(it['title']):
            uses[w] = uses.get(w, 0) + 1
    for it in items:
        if it['source'] != 'FDA' or it['names']:
            continue
        sure = CONFIRMED_NAMES.get(headline_key(it['title']))
        if sure:
            it['names'], it['nameLabel'], it['namesFrom'] = list(sure[0]), sure[1], 'FDA page'
            continue
        mine, target, scored = topic_words(it['title']), topic_words(indication(it['title'])), []
        for other in items:
            if other['source'] == 'FDA' or not other['names']:
                continue
            days = abs((datetime.fromisoformat(it['date']) - datetime.fromisoformat(other['date'])).days)
            shared = mine & topic_words(other['title'])
            if days > max_days or not shared:
                continue
            rare = {w for w in shared & target & topic_words(indication(other['title'])) if uses[w] == 2 and len(w) >= 7}
            scored.append((len(shared), len(shared) >= 3 or bool(rare) and 2 * len(rare) >= len(target), other))
        scored.sort(key=lambda x: -x[0])
        # The best match must be a sure one, and better than every other headline.
        if scored and scored[0][1] and (len(scored) == 1 or scored[0][0] > scored[1][0]):
            it['names'] = list(scored[0][2]['names'])
            it['namesFrom'] = 'Drugs.com'
            label = readable_name(scored[0][2]['title'], it['names'])
            if label:
                it['nameLabel'] = label


def is_fda_item(item: ET.Element, title: str) -> bool:
    src = item.find('source')
    if src is not None and 'fda.gov' in (src.get('url') or '').lower():
        return True
    return bool(FDA_SUFFIX.search(title))


def collect(known: dict[str, set[str]] | None = None) -> list[dict]:
    known = known_names() if known is None else known
    cutoff = (datetime.now(timezone.utc) - timedelta(days=MAX_AGE_DAYS)).strftime('%Y-%m-%d')
    items: list[dict] = []

    for feed_url in GOOGLE_FEEDS:
        root = fetch(feed_url)
        if root is None:
            continue
        for item in root.iter('item'):
            title = (item.findtext('title') or '').strip()
            # Google appends the publisher — keep only FDA's own pages.
            if not is_fda_item(item, title):
                continue
            title = FDA_SUFFIX.sub('', title)
            # Generic fda.gov index pages sometimes match the query ("Fast
            # Track Approvals", "What Is the Approval Process…"). Real press
            # headlines start with "FDA <verb>s …".
            # CBER announces cell & gene therapies as "CBER Statement on FDA
            # Approval of …" (Zenddmya, 22.12.2026).
            if not re.match(r'(u\.s\.\s+)?fda (approves|authorizes|grants|expands|clears)\b|cber statement on fda approval of\b', title, re.I):
                continue
            date = parse_date(item)
            if not date or date < cutoff:
                continue
            items.append({
                'title': title,
                'url': (item.findtext('link') or '').strip(),
                'date': date,
                'source': 'FDA',
                'names': extract_names(title, known),
            })

    root = fetch(DRUGSCOM_FEED)
    if root is not None:
        for item in root.iter('item'):
            title = (item.findtext('title') or '').strip()
            # Keep approval announcements only (the feed is already curated,
            # but titles like "... Submits NDA" occasionally slip in).
            if not re.search(r'approv', title, re.I):
                continue
            date = parse_date(item)
            if not date or date < cutoff:
                continue
            items.append({
                'title': title,
                'url': (item.findtext('link') or '').strip(),
                'date': date,
                'source': 'Drugs.com',
                'names': extract_names(title, known),
            })

    # Dedupe on normalized title, newest first, cap.
    seen: set[str] = set()
    out: list[dict] = []
    for it in sorted(items, key=lambda x: x['date'], reverse=True):
        key = re.sub(r'[^a-z0-9]', '', it['title'].lower())[:80]
        if key in seen:
            continue
        seen.add(key)
        out.append(it)
    name_unnamed(out)
    return out[:MAX_ITEMS]


def main() -> int:
    out_path = Path(sys.argv[1] if len(sys.argv) > 1 else
                    Path(__file__).resolve().parent.parent / 'announcements.json')
    items = collect()
    if not items:
        # Never publish an empty file over a good one: leaving the previous
        # snapshot in place is strictly better than wiping the banner.
        print('[announcements] WARN: no items collected — keeping existing file', file=sys.stderr)
        return 0 if out_path.exists() else 1
    doc = {
        'generated': datetime.now(timezone.utc).strftime('%Y-%m-%d'),
        'items': items,
    }
    out_path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    named = sum(1 for i in items if i['names'])
    fda = sum(1 for i in items if i['source'] == 'FDA')
    print(f'[announcements] wrote {len(items)} items ({fda} from FDA, {len(items) - fda} from Drugs.com; '
          f'{named} with drug names) -> {out_path}')
    if not fda:
        print('[announcements] WARN: no FDA press release in the feed — only third-party items', file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
