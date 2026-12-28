"""Scrambled passages in label text — mirror of scrambled.mjs, which says why
(shared cases: tests/fixtures/smpc/scrambled-cases.json)."""
import re

U = r'\x00-\x08\x0b\x0e-\x1f\x7f\x81\x8d\x8f\x90\x9d'                  # control characters without a cp1252 meaning
L = r'\x00-\x02\x04-\x08\x0e-\x1f\x7f\x81\x8d\x8f\x90\x9d'                # of these, not a mere (shifted) space or line break
ANY = re.compile(r'[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]')
LOST = [re.compile(x) for x in (rf'[{U}][{L}]|[{L}][{U}]', rf'[0-9][.,]?[{L}]|[{L}][.,]?[0-9]',
                                r'(?:^|[ \t\n(<>≤≥=~])[\x13-\x1c](?:[ \t\n).,%]|\Z)', r'[^ \t\n\r] *[\x94\x95] ?[0-9]')]
TOKEN = re.compile(rf'[^ \t\n\r\f\xa0]*[{U}][^ \t\n\r\f\xa0]*')
SHORT = set('mg kg of to or in by the and for with not per day dose was were are from than'.split())
COMMON = set('common uncommon patients treatment clinical adverse reactions weight adults elderly daily years'.split())
CANDIDATE = re.compile(r'[$-\]]{5,}')
SHIFTED = re.compile(r'[^A-Za-z]?([A-Z]?[a-z]{4,})[^A-Za-z]?')
WITHHELD = 'unreadable in the official PDF (font without character map)'


def _raw(s):
    if isinstance(s, dict):
        s = '' if s.get('missing') else '\n'.join([s.get('text') or '', *(s.get('tables') or [])])
    return re.sub(r'(?i)</?[a-z][^>]*>', ' ', s) if isinstance(s, str) else ''


def _up29(w):
    return ''.join(chr(ord(c) + 29) for c in w)


def scrambled_sections(sections):
    """Names of the sections that hold a scrambled passage."""
    texts = {k: _raw(s) for k, s in (sections or {}).items()}
    words = None
    bad = set()
    for k, t in texts.items():
        if ANY.search(t) and (any(r.search(t) for r in LOST)
                              or any(x in SHORT for w in TOKEN.findall(t) for x in re.findall('[a-z]+', _up29(w)))):
            bad.add(k)
            continue
        for w in CANDIDATE.findall(t):
            m = SHIFTED.fullmatch(_up29(w))
            if m and len(m[1]) >= 5:
                if words is None:
                    words = COMMON | set(re.findall(r'[a-z]{5,}', '\n'.join(texts.values()).lower()))
                if m[1].lower() in words:
                    bad.add(k)
                    break
    return [k for k, t in texts.items() if k in bad or (bad and ANY.search(t))]


def clean_text(t):
    """Stray characters of a readable text: Windows-1252 punctuation restored, other
    control characters dropped (a space between two words)."""
    if not ANY.search(t):
        return t
    t = re.sub(r'[\x80-\x9f]', lambda m: m[0].encode('latin-1').decode('cp1252', 'ignore') or m[0], t)
    return re.sub(f'[{U}]', '', re.sub(rf'(?<=[^ \t\n\r\f])[{U}]+(?=[^ \t\n\r\f])', ' ', t))


def clean_sections(sections):
    return {k: clean_text(s) if isinstance(s, str) else
            {**s, **({'text': clean_text(s['text'])} if s.get('text') else {}), **({'tables': [clean_text(x) for x in s['tables']]} if s.get('tables') else {})}
            if isinstance(s, dict) else s for k, s in sections.items()}


def withhold(sections, names):
    """The same sections with the scrambled ones emptied, marked missing, and saying why."""
    return {k: ({**({'title': s['title']} if isinstance(s, dict) and s.get('title') else {}), 'text': '', 'missing': True, 'withheld': WITHHELD} if k in names else s)
            for k, s in sections.items()}
