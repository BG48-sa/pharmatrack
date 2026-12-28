#!/usr/bin/env python3
"""Quality gates for a DrugRadar data release.

WHY THIS EXISTS
  The nightly refresh rebuilds the bundled snapshots and deploys them. A build
  that FINISHES is not a build that is RIGHT: an upstream layout change, an
  error page saved as data, or a parser bug can produce a smaller, emptier or
  shifted dataset that still deploys. This script compares the CANDIDATE data
  (the working tree: frontend/*.json, smpc-data/, uspi-data/) with the
  PUBLISHED release (the data/ folder of the gh-pages branch — exactly what
  users see) and fails when the candidate would be a regression. The Action
  runs it BEFORE anything is committed or deployed, so a failing candidate
  never reaches users: the previous release simply stays live, on the web and
  in the native apps alike (they download the same files).

  Run it locally before committing a manual label extraction:
    python3 scripts/validate-release.py --published-ref origin/gh-pages

GATES (each is recorded in the report; any FAIL exits 1)
  G1 every snapshot parses and stays within a size band of the published copy
  G2 EMA catalogue: counts do not collapse, no product vanishes, the EMA report
     date does not move backwards and is not stale (a frozen upstream feed is
     otherwise invisible — an unchanged run publishes nothing and reports success)
  G3 EMA records: required fields present, dates plausible
  G4 CBER cell & gene therapy snapshot never shrinks; the US recent-approvals
     list is complete, newest first, fresh (<=45 d) and does not collapse
  G5 label corpora (SmPC / USPI): no file vanishes beyond a small allowance, no
     required section is lost, no catastrophic text shrink, US pairing counts
     do not drop
  G6 agreement across the app's views: every age limit in an extracted US label
     appears in the curated CBER row for that product; EU indications are
     sourced from the SmPC wherever an extract exists, and the share of records
     where EMA's table disagrees with the SmPC on age limits stays small
  G8 the approval → label reconciliation queue (pending-labels.json): every
     entry carries a known status, a verified entry carries its source hash
     and document reference, no entry the published release had already
     verified falls back to an open state — except by an audited retraction
     (the label belonged to another product), at most a few per release —
     and the queue is not older than the published one
  G7 the MEANING extracted from a label, not just the file: every required
     section is compared text-for-text with the published copy. A section that
     changed although the source document did not (same sourceSha) is parser
     drift and fails; a US label whose version date went backwards fails; a
     corpus where more than a set share of labels changed at once fails (an
     upstream or parser accident, not the weekly trickle of label updates). A
     source that changed while no section text moved is only listed — the
     extractor may have missed an update, a person should look.
     The source fingerprint is the extract's own `sourceSha` or, for extracts
     made before the extractors recorded one, the verified entry in
     label-fingerprints.json (scripts/label-fingerprints.mjs). Coverage is
     part of the gate: a label that is new or whose text changed must carry a
     fingerprint, and the number of labels without one never rises — "0 labels
     with parser drift" must mean every label was actually compared.
  G9 whose label it is (scripts/smpc/eu_registration.py): no stored SmPC names
     another EU authorisation in section 8, carries EMA's "no longer authorised"
     stamp, or is older than the authorisation it is shown for — whatever its hash
     and download date say. Labels whose number was never recorded cannot be
     checked: they are counted; fewer checkable labels are a warning, and only a
     collapse (less than half of the published release) fails. A single wrong label
     has been withdrawn before the gates run (smpc/withdraw-wrong-labels.py), so a
     failure here means many at once: our own fault, or a broken source.
  G10 no scrambled text (scripts/smpc/scrambled.mjs): no EU or US label holds a
     passage whose characters the PDF font did not map. Affected sections have been
     withheld, with the reason, before the gates run (smpc/withhold-scrambled.py);
     G5 and G7 name them and accept a few per release.

OUTPUT
  A JSON report (--report) listing every gate with its numbers, so a failure
  names the file, the rule and the values that tripped it — plus a change list
  (added / removed / updated medicines and labels, with the sections that
  changed), also written as Markdown (--changes) so that months later anyone
  can see exactly what a given release changed and why it was accepted.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
FRONTEND = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from agephrases import age_thresholds  # noqa: E402
sys.path.insert(0, os.path.join(HERE, 'smpc'))
import eu_registration  # noqa: E402
from scrambled import scrambled_sections  # noqa: E402

SNAPSHOTS = ['ema-medicines.json', 'novel-approvals.json', 'pdufa.json', 'critical-medicines.json',
             'cgt-products.json', 'disease-entities.json', 'biomarkers.json', 'fda-cdx.json', 'announcements.json',
             'us-recent.json', 'pending-labels.json', 'eu-extensions.json']
# Allowed relative size change per snapshot (candidate vs published).
SIZE_BAND = {'ema-medicines.json': 0.15, 'announcements.json': 0.80,
             # small; every CHMP meeting adds ~10 opinions with their wording
             'eu-extensions.json': 1.50,
             # the label queue is small and legitimately jumps when a batch of labels is verified
             'pending-labels.json': 1.50,
             # the curated PDUFA watchlist is tiny and refilled in batches (5 → 38 entries on
             # 21.10.2026); an empty or exhausted list is caught by the freshness watchdog instead
             'pdufa.json': 6.00}
SIZE_BAND_DEFAULT = 0.35
# Approval → label reconciliation queue (scripts/label-reconciliation.py): gate G8
MAX_NEW_RETRACTIONS = 5   # verified labels withdrawn (with audit record) in one release; more = a bug, not housekeeping
MAX_NEW_WITHHELD = 5      # labels with sections newly withheld as scrambled in the source (G10)
QUEUE_STATUSES = {'AWAITING_USPI', 'AWAITING_EC_DECISION', 'AWAITING_SMPC', 'LABEL_AVAILABLE', 'LABEL_VERIFIED'}

SMPC_REQUIRED = ['4.1', '4.2', '4.3', '4.4', '4.8']
USPI_REQUIRED = ['indications', 'dosage', 'contraindications', 'warnings', 'adverse_reactions']
ISO = re.compile(r'^\d{4}-\d{2}-\d{2}$')


def load(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def section_text(v):
    if v is None:
        return ''
    if isinstance(v, str):
        return v
    if isinstance(v, dict):
        return '' if v.get('missing') else str(v.get('text') or '')
    return str(v)


def withheld(doc):
    """Sections emptied because the source document is scrambled there (smpc/scrambled.mjs)."""
    return {k for k, v in (doc.get('sections') or {}).items() if isinstance(v, dict) and v.get('missing') and v.get('withheld')}


def label_profile(doc, required):
    secs = doc.get('sections') or {}
    have = {k for k in required if section_text(secs.get(k)).strip()}
    total = sum(len(section_text(v)) for v in secs.values()) if isinstance(secs, dict) else 0
    return have, total


def section_sha(v):
    txt = re.sub(r'\s+', ' ', section_text(v)).strip()
    return hashlib.sha256(txt.encode('utf-8')).hexdigest()[:16] if txt else ''


def load_ledger(directory):
    """label-fingerprints.json of a candidate / published data folder ({} when absent)."""
    try:
        j = load(os.path.join(directory, 'label-fingerprints.json'))
        return {'smpc': j.get('smpc') or {}, 'uspi': j.get('uspi') or {}, 'registration': j.get('registration') or {}}
    except Exception:  # noqa: BLE001
        return {'smpc': {}, 'uspi': {}, 'registration': {}}


def ledger_sha(corpus, doc, entry):
    """The ledger's fingerprint, only while the extract is still the one that was verified."""
    if not isinstance(entry, dict) or not entry.get('sha'):
        return None
    if corpus == 'smpc':
        return entry['sha'] if entry.get('retrieved') and entry.get('retrieved') == doc.get('retrieved') else None
    return entry['sha'] if entry.get('setId') and entry.get('setId') == doc.get('splSetId') and entry.get('effective') == doc.get('effective') else None


def fingerprint(corpus, doc, *entries):
    """Source fingerprint of an extract (mirrors fingerprintOf in scripts/label-fingerprints.mjs).

    EU: the extract's own sourceSha, else the ledger's. US: an own fingerprint
    counts as such only when it covers the label alone (shaScope 'label');
    extracts written before 9.11.2026 hashed openFDA's harmonisation block too,
    which changes without the label changing — a ledger entry supersedes those,
    and without one they are marked 'full:' (comparable only with each other).
    """
    own = doc.get('sourceSha')
    led = next((s for s in (ledger_sha(corpus, doc, e) for e in entries) if s), None)
    if corpus == 'smpc':
        return own or led
    if own and doc.get('shaScope') == 'label':
        return own
    return led or (f'full:{own}' if own else None)


def label_name(doc, fallback):
    return doc.get('brand') or doc.get('slug') or fallback


def ema_key(rec):
    # EPAR slug is the stable identity of an EMA product (names get re-branded)
    url = (rec.get('url') or '')
    slug = url.split('/EPAR/')[1].strip() if '/EPAR/' in url else ''
    return slug or (rec.get('n') or '').strip().lower()


class Report:
    def __init__(self):
        self.gates = []

    def add(self, gid, name, ok, detail, skipped=False):
        self.gates.append({'id': gid, 'name': name, 'status': 'skip' if skipped else ('pass' if ok else 'FAIL'), 'detail': detail})
        mark = 'skip' if skipped else ('pass' if ok else 'FAIL')
        print(f'[{mark:4}] {gid} {name}: {detail}')

    @property
    def failed(self):
        return [g for g in self.gates if g['status'] == 'FAIL']


def published_from_ref(ref):
    """Extract data/ of a git ref (e.g. origin/gh-pages) into a temp dir."""
    tmp = tempfile.mkdtemp(prefix='drugradar-published-')
    repo = os.path.dirname(FRONTEND)
    archive = subprocess.run(['git', 'archive', ref, 'data'], cwd=repo, capture_output=True)
    if archive.returncode != 0:
        raise SystemExit(f'cannot read {ref}: {archive.stderr.decode(errors="replace").strip()}')
    subprocess.run(['tar', '-x', '-C', tmp], input=archive.stdout, check=True)
    return os.path.join(tmp, 'data')


def write_changes_md(path, changes, status, r, a):
    """Human-readable change list: what this release changes versus the one that is live."""
    out = [f'# DrugRadar data release — change list ({a.today})', '',
           f'Validation: **{status}** ({len(r.failed)} failing of {len(r.gates)} gates)', '']
    ema = changes.get('ema') or {}
    if ema:
        rd = ema.get('reportDate') or [None, None]
        out += ['## EMA catalogue', '', f'EMA report date: {rd[0]} → {rd[1]}', '']
        for lst, title in (('authorised', 'Authorised'), ('pipeline', 'Expected (pending CHMP opinion)'), ('gone', 'Withdrawn / refused')):
            d = ema.get(lst) or {}
            if d.get('added') or d.get('removed'):
                out.append(f'### {title}')
                out += [f'- added: {x}' for x in d.get('added', [])]
                out += [f'- removed: {x}' for x in d.get('removed', [])]
                out.append('')
        if not any((ema.get(l) or {}).get('added') or (ema.get(l) or {}).get('removed') for l in ('authorised', 'pipeline', 'gone')):
            out += ['No medicine entered or left any list.', '']
    for corpus, title in (('smpc', 'EU labels (SmPC)'), ('uspi', 'US labels (USPI)')):
        d = (changes.get('labels') or {}).get(corpus)
        if d is None:
            continue
        out += [f'## {title}', '', f'added {len(d["added"])} · removed {len(d["removed"])} · updated {len(d["updated"])}', '']
        fp = d.get('fingerprints')
        if fp:
            n_without = len(fp['without'])
            out += [f'Source fingerprints: {fp["total"] - n_without} of {fp["total"]} labels (own {fp["own"]}, verified ledger {fp["ledger"]})'
                    + (f' — WITHOUT: {", ".join(fp["without"][:30])}' if n_without else '')
                    + f'; parser-drift check compared {fp["comparedBySource"]} labels by source, {fp["notComparable"]} not comparable', '']
        out += [f'- added: {x}' for x in d['added'][:50]]
        out += [f'- removed: {x}' for x in d['removed'][:50]]
        for u in d['updated'][:200]:
            eff = f' ({u["effective"][0]} → {u["effective"][1]})' if u.get('effective') and u['effective'][0] != u['effective'][1] else ''
            out.append(f'- updated: {u["name"]} — sections {", ".join(u["sections"])}{eff}')
        if len(d['updated']) > 200:
            out.append(f'- … and {len(d["updated"]) - 200} more')
        for key, label in (('parserDrift', 'PARSER DRIFT (same source, different text)'), ('versionBackwards', 'VERSION WENT BACKWARDS'),
                           ('sourceChangedTextSame', 'source changed, extracted text did not — check')):
            if d.get(key):
                out += ['', f'**{label}:** ' + '; '.join(d[key][:30])]
        out.append('')
    if changes.get('snapshots'):
        out += ['## Other snapshots that changed', ''] + [f'- {f}' for f in changes['snapshots']] + ['']
    out += ['## Gates', ''] + [f'- [{g["status"]}] {g["id"]} {g["name"]}: {g["detail"]}' for g in r.gates] + ['']
    with open(path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(out))
    print(f'change list written to {path}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--candidate', default=FRONTEND, help='frontend/ directory holding the candidate data')
    ap.add_argument('--published', help='data/ directory of the currently published release')
    ap.add_argument('--published-ref', help='git ref whose data/ folder is the published release (e.g. origin/gh-pages)')
    ap.add_argument('--report', default=None, help='write the JSON report here')
    ap.add_argument('--max-vanished', type=int, default=3, help='EMA products / label files allowed to disappear')
    ap.add_argument('--max-label-regressions', type=int, default=0)
    ap.add_argument('--max-ema-age', type=int, default=21, help="fail if EMA's own report date is older than this many days")
    ap.add_argument('--changes', default=None, help='write the human-readable change list (Markdown) here')
    ap.add_argument('--max-parser-drift', type=int, default=0, help='labels whose sections may change while the source document did not')
    ap.add_argument('--max-changed-share', type=float, default=0.5, help='fail if more than this share of a label corpus changed in one release')
    ap.add_argument('--today', default=datetime.date.today().isoformat())
    a = ap.parse_args()

    if not a.published and not a.published_ref:
        ap.error('give --published DIR or --published-ref REF')
    pub = a.published or published_from_ref(a.published_ref)
    cand = a.candidate
    r = Report()

    # ---- G1: snapshots parse + size band -------------------------------------
    cand_json, pub_json = {}, {}
    for f in SNAPSHOTS:
        cp, pp = os.path.join(cand, f), os.path.join(pub, f)
        try:
            cand_json[f] = load(cp)
        except Exception as e:  # noqa: BLE001
            r.add('G1', f'{f} parses', False, f'candidate unreadable: {e}')
            continue
        if not os.path.exists(pp):
            r.add('G1', f'{f} size band', True, 'new file — no published copy to compare', skipped=True)
            continue
        try:
            pub_json[f] = load(pp)
        except Exception as e:  # noqa: BLE001
            r.add('G1', f'{f} size band', True, f'published copy unreadable ({e}) — skipped', skipped=True)
            continue
        cs, ps = os.path.getsize(cp), os.path.getsize(pp)
        band = SIZE_BAND.get(f, SIZE_BAND_DEFAULT)
        rel = (cs - ps) / ps if ps else 0.0
        r.add('G1', f'{f} size band ±{int(band * 100)}%', abs(rel) <= band, f'{ps} → {cs} bytes ({rel:+.1%})')

    # ---- G2 / G3: EMA catalogue ---------------------------------------------
    ce, pe = cand_json.get('ema-medicines.json'), pub_json.get('ema-medicines.json')
    if ce and pe:
        ca, cp_, cg = ce.get('authorised', []), ce.get('pipeline', []), ce.get('gone', [])
        pa, pp_, pg = pe.get('authorised', []), pe.get('pipeline', []), pe.get('gone', [])
        r.add('G2', 'EMA authorised count', len(ca) >= max(1000, len(pa) - 5), f'{len(pa)} → {len(ca)}')
        r.add('G2', 'EMA withdrawn/refused count', len(cg) >= len(pg) - 5, f'{len(pg)} → {len(cg)}')
        r.add('G2', 'EMA pending count plausible', 0 <= len(cp_) <= 80, f'{len(pp_)} → {len(cp_)}')
        names = lambda d: {x.get('n', '').lower() for x in d.get('authorised', []) + d.get('pipeline', []) + d.get('gone', [])}  # noqa: E731
        vanished = sorted(names(pe) - names(ce))
        r.add('G2', 'EMA products vanished', len(vanished) <= a.max_vanished, f'{len(vanished)} (max {a.max_vanished}): {", ".join(vanished[:10])}')
        r.add('G2', 'EMA report date not moving back', (ce.get('generated') or '') >= (pe.get('generated') or ''), f'{pe.get("generated")} → {ce.get("generated")}')
        limit = (datetime.date.fromisoformat(a.today) + datetime.timedelta(days=7)).isoformat()
        bad = [x.get('n') for x in ca if not (x.get('n') and x.get('url') and ISO.match(x.get('d') or '') and '1995-01-01' <= x['d'] <= limit)]
        r.add('G3', 'EMA authorised: name, URL, plausible MA date', not bad, f'{len(bad)} bad: {", ".join(str(b) for b in bad[:8])}')
        empty_inn = sum(1 for x in ca if not x.get('inn')) / max(1, len(ca))
        empty_ind = sum(1 for x in ca if not x.get('ind')) / max(1, len(ca))
        r.add('G3', 'EMA authorised: INN / indication filled', empty_inn <= 0.02 and empty_ind <= 0.05, f'empty INN {empty_inn:.1%}, empty indication {empty_ind:.1%}')
        bad_gone = [x.get('n') for x in cg if x.get('e') and x.get('d') and x['e'] < x['d']]
        r.add('G3', 'EMA withdrawn: end date not before MA', not bad_gone, f'{len(bad_gone)}: {", ".join(bad_gone[:8])}')
        bad_pipe = [x.get('n') for x in cp_ if not ISO.match(x.get('op') or '') or x.get('outcome') not in ('positive', 'unknown')]
        r.add('G3', 'EMA pending: opinion date + outcome', not bad_pipe, f'{len(bad_pipe)}: {", ".join(bad_pipe[:8])}')
    elif ce and not pe:
        r.add('G2', 'EMA catalogue comparison', True, 'no published copy', skipped=True)
    if ce:
        # EMA republishes the report roughly weekly, so three missed cycles means
        # the feed itself has stopped moving. Fail, so the job's failure mail is
        # the alarm: a stale feed otherwise passes every other gate in silence.
        gen = ce.get('generated') or ''
        age = (datetime.date.fromisoformat(a.today) - datetime.date.fromisoformat(gen)).days if ISO.match(gen) else None
        r.add('G2', f'EMA report date fresh (<={a.max_ema_age}d)', age is not None and age <= a.max_ema_age,
              f'{gen or "missing"}, {age if age is not None else "?"} days old')

    # ---- G4: CBER snapshot ----------------------------------------------------
    cc, pc = cand_json.get('cgt-products.json'), pub_json.get('cgt-products.json')
    if isinstance(cc, dict):
        bad = [k for k, v in cc.items() if not (isinstance(v, dict) and v.get('d') and v.get('n'))]
        prev_n = len(pc) if isinstance(pc, dict) else 0
        r.add('G4', 'CBER cell & gene therapy snapshot never shrinks', len(cc) >= prev_n and not bad, f'{prev_n} → {len(cc)} products, {len(bad)} malformed')

    # US "Recent Approvals" list: original NDA/BLA approvals, newest first
    cu, pu = cand_json.get('us-recent.json'), pub_json.get('us-recent.json')
    if isinstance(cu, dict):
        items = cu.get('items') or []
        dates = [x.get('orig', '') for x in items]
        newest = dates[0] if dates else ''
        age = (datetime.date.fromisoformat(a.today) - datetime.date(int(newest[:4]), int(newest[4:6]), int(newest[6:8]))).days if len(newest) == 8 else None
        bad = [x.get('application_number') for x in items if not (str(x.get('application_number', '')).startswith(('NDA', 'BLA')) and len(x.get('orig', '')) == 8 and x.get('products'))]
        prev_n = len(pu.get('items') or []) if isinstance(pu, dict) else 0
        r.add('G4', 'US recent approvals: complete, sorted, fresh',
              len(items) >= 20 and not bad and dates == sorted(dates, reverse=True) and age is not None and age <= 45 and len(items) >= 0.7 * prev_n,
              f'{prev_n} → {len(items)} approvals, newest {newest or "missing"} ({age if age is not None else "?"} days old), {len(bad)} malformed')

    # ---- G5: label corpora ----------------------------------------------------
    for corpus, cdir, required in (('smpc', 'smpc-data', SMPC_REQUIRED), ('uspi', 'uspi-data', USPI_REQUIRED)):
        cpath, ppath = os.path.join(cand, cdir), os.path.join(pub, corpus)
        if not os.path.isdir(ppath):
            r.add('G5', f'{corpus} corpus', True, 'no published corpus to compare', skipped=True)
            continue
        if not os.path.isdir(cpath):
            r.add('G5', f'{corpus} corpus present', False, f'{cpath} missing')
            continue
        cfiles = {f for f in os.listdir(cpath) if f.endswith('.json')}
        pfiles = {f for f in os.listdir(ppath) if f.endswith('.json')}
        vanished = sorted(pfiles - cfiles)
        # A label whose medicine left the authorised list (withdrawn, revoked,
        # renamed to a new EPAR slug) is removed on purpose — only unexplained
        # disappearances count against the limit.
        authorised = {re.sub(r'-previously-.*$', '', (m.get('url') or '').split('/EPAR/')[-1].strip())
                      for m in ((ce or {}).get('authorised') or []) if '/EPAR/' in (m.get('url') or '')}
        retired = [f for f in vanished if authorised and f[:-5] not in authorised]
        # A label withdrawn because it belongs to another authorisation (G9): the
        # extractor names it. Few at a time — more would be a bug.
        rejected = {}
        if corpus == 'smpc' and os.path.exists(os.path.join(cand, 'smpc-index.json')):
            rejected = load(os.path.join(cand, 'smpc-index.json')).get('rejected') or {}
        withdrawn = [f for f in vanished if f not in retired and rejected.get(f[:-5])][:MAX_NEW_RETRACTIONS]
        unexplained = [f for f in vanished if f not in retired and f not in withdrawn]
        r.add('G5', f'{corpus} files vanished', len(unexplained) <= a.max_vanished,
              f'{len(pfiles)} → {len(cfiles)} files; vanished {len(unexplained)} (max {a.max_vanished}): {", ".join(unexplained[:8])}'
              + (f'; retired with their medicine {len(retired)}: {", ".join(f[:-5] for f in retired[:12])}' if retired else '')
              + (f'; withdrawn as another authorisation\'s document {len(withdrawn)}: {", ".join(f[:-5] for f in withdrawn)}' if withdrawn else ''))
        regressions, shrunk, unreadable, withheld_new = [], [], [], []
        match_c, match_p = {}, {}
        for f in sorted(pfiles & cfiles):
            try:
                pd_, cd_ = load(os.path.join(ppath, f)), load(os.path.join(cpath, f))
            except Exception:  # noqa: BLE001
                unreadable.append(f)
                continue
            ph, pt = label_profile(pd_, required)
            ch, ct = label_profile(cd_, required)
            # A section withheld because the source is scrambled (G10) is named, not
            # counted as lost — for a few labels per release; more would be a bug.
            held = withheld(cd_) - withheld(pd_)
            if held:
                withheld_new.append(f'{f[:-5]} {"/".join(sorted(held))}')
            lost = ph - ch - (held if len(withheld_new) <= MAX_NEW_WITHHELD else set())
            pt -= sum(len(section_text((pd_.get('sections') or {}).get(k))) for k in held)
            if lost:
                regressions.append(f'{f} lost {"/".join(sorted(lost))}')
            if pt >= 2000 and ct < 0.4 * pt:
                shrunk.append(f'{f} {pt}→{ct} chars')
            if corpus == 'uspi':
                match_p[pd_.get('match') or 'none'] = match_p.get(pd_.get('match') or 'none', 0) + 1
                match_c[cd_.get('match') or 'none'] = match_c.get(cd_.get('match') or 'none', 0) + 1
        r.add('G5', f'{corpus} files readable', not unreadable, f'{len(unreadable)} unreadable: {", ".join(unreadable[:8])}')
        r.add('G5', f'{corpus} required sections kept ({"/".join(required)})', len(regressions) <= a.max_label_regressions and len(withheld_new) <= MAX_NEW_WITHHELD, f'{len(regressions)} regressions: {"; ".join(regressions[:8])}'
              + (f'; withheld as scrambled in the source (limit {MAX_NEW_WITHHELD} labels) {len(withheld_new)}: {"; ".join(withheld_new[:8])}' if withheld_new else ''))
        r.add('G5', f'{corpus} no catastrophic text shrink (<40%)', not shrunk, f'{len(shrunk)}: {"; ".join(shrunk[:8])}')
        if corpus == 'uspi':
            paired_p = match_p.get('brand', 0) + match_p.get('substance', 0)
            paired_c = match_c.get('brand', 0) + match_c.get('substance', 0)
            r.add('G5', 'US label pairing not dropping', paired_c >= paired_p - 5, f'brand {match_p.get("brand", 0)}→{match_c.get("brand", 0)}, substance {match_p.get("substance", 0)}→{match_c.get("substance", 0)}')

    # ---- G6: agreement across views --------------------------------------------
    cc = cand_json.get('cgt-products.json')
    uspi_idx_path = os.path.join(cand, 'uspi-index.json')
    if isinstance(cc, dict) and os.path.exists(uspi_idx_path):
        try:
            by_brand = {str(v.get('brand') or '').lower(): slug for slug, v in (load(uspi_idx_path).get('drugs') or {}).items()}
        except Exception:  # noqa: BLE001
            by_brand = {}
        compared, bad = 0, []
        for bla, row in cc.items():
            slug = by_brand.get(str(row.get('n') or '').lower())
            path = os.path.join(cand, 'uspi-data', f'{slug}.json') if slug else None
            if not path or not os.path.exists(path):
                continue
            try:
                sec = (load(path).get('sections') or {}).get('indications') or {}
            except Exception:  # noqa: BLE001
                continue
            label_ages = age_thresholds(section_text(sec))
            curated_ages = age_thresholds(row.get('i') or '')
            if not label_ages or not curated_ages:
                continue
            compared += 1
            if not label_ages <= curated_ages:
                bad.append(f"{row.get('n')} label {sorted(label_ages)} vs curated {sorted(curated_ages)}")
        r.add('G6', 'CBER curated rows carry the age limits of the US label', not bad, f'{compared} compared, {len(bad)} disagree: {"; ".join(bad[:5])}')
    if ce:
        auth = ce.get('authorised', [])
        smpc_dir = os.path.join(cand, 'smpc-data')
        slugs_with_extract = 0
        for x in auth:
            slug = (str(x.get('url') or '').split('/EPAR/')[1] if '/EPAR/' in str(x.get('url') or '') else '').replace('-previously-', '').lower()
            slug = slug.split('-previously-')[0]
            if slug and os.path.exists(os.path.join(smpc_dir, f'{slug}.json')):
                slugs_with_extract += 1
        from_smpc = sum(1 for x in auth if x.get('indSrc') == 'smpc')
        disagree = [x.get('n') for x in auth if x.get('indT')]
        r.add('G6', 'EU indications sourced from the SmPC where an extract exists', from_smpc >= 0.95 * slugs_with_extract, f'{from_smpc} of {slugs_with_extract} records with an extract')
        r.add('G6', 'EMA table vs SmPC age-limit disagreements stay rare', len(disagree) <= max(10, 0.1 * max(1, from_smpc)), f'{len(disagree)} records: {", ".join(str(d) for d in disagree[:8])}')
        if pe and any(x.get('indSrc') for x in pe.get('authorised', [])):
            pub_from_smpc = sum(1 for x in pe.get('authorised', []) if x.get('indSrc') == 'smpc')
            r.add('G6', 'SmPC-sourced indications not dropping', from_smpc >= pub_from_smpc - 20, f'{pub_from_smpc} → {from_smpc}')

    # ---- G8: approval → label reconciliation queue ------------------------------
    cq, pq = cand_json.get('pending-labels.json'), pub_json.get('pending-labels.json')
    if isinstance(cq, dict):
        entries = [e for e in cq.get('entries') or [] if isinstance(e, dict)]
        bad = [str(e.get('id')) for e in entries if not e.get('id') or not e.get('drug') or e.get('jurisdiction') not in ('FDA', 'EMA')
               or e.get('status') not in QUEUE_STATUSES or not e.get('statusSince')]
        r.add('G8', 'label queue: entries well-formed', not bad, f'{len(entries)} entries, {len(bad)} malformed: {", ".join(bad[:8])}')
        unverified = [e['id'] for e in entries if e.get('status') == 'LABEL_VERIFIED'
                      and not ((e.get('label') or {}).get('sha256') and ((e.get('label') or {}).get('url') or (e.get('label') or {}).get('setId')))]
        r.add('G8', 'label queue: verified entries carry source hash + document reference', not unverified, f'{len(unverified)}: {", ".join(unverified[:8])}')
        ids = [e['id'] for e in entries if e.get('id')]
        r.add('G8', 'label queue: ids unique', len(ids) == len(set(ids)), f'{len(ids)} ids, {len(ids) - len(set(ids))} duplicates')
        if isinstance(pq, dict):
            pub_verified = {e.get('id') for e in pq.get('entries') or [] if isinstance(e, dict) and e.get('status') == 'LABEL_VERIFIED'}
            cand_status = {e.get('id'): e.get('status') for e in entries}
            # The one exception: an audited retraction (label-reconciliation.py
            # Queue.retract) — the document the verification rested on belongs to
            # another product. It must carry date, reason, set ID and hash of the
            # withdrawn evidence (EU: its URL and hash), and only a few may arrive in one release.
            def audited(e):
                rt = e.get('retraction')
                return isinstance(rt, dict) and all(rt.get(k) for k in ('date', 'reason', 'sha256', 'setId' if e.get('jurisdiction') != 'EMA' else 'url')) and ISO.match(str(rt.get('date')))
            retracted = {e['id'] for e in entries if e.get('status') != 'LABEL_VERIFIED' and audited(e)}
            pub_retracted = {e.get('id') for e in pq.get('entries') or [] if isinstance(e, dict) and e.get('retraction')}
            regressed = sorted(i for i in pub_verified if i in cand_status and cand_status[i] != 'LABEL_VERIFIED' and i not in retracted)
            r.add('G8', 'label queue: no verified hand-over regresses', not regressed, f'{len(regressed)}: {", ".join(regressed[:8])}')
            new_retr = sorted(retracted - pub_retracted)
            malformed = sorted(e['id'] for e in entries if e.get('retraction') and not audited(e))
            r.add('G8', 'label queue: retractions audited and few', not malformed and len(new_retr) <= MAX_NEW_RETRACTIONS,
                  f'{len(new_retr)} new (limit {MAX_NEW_RETRACTIONS}): {", ".join(new_retr[:8])}' + (f'; malformed: {", ".join(malformed[:8])}' if malformed else ''))
            r.add('G8', 'label queue: not older than the published queue', (cq.get('generated') or '') >= (pq.get('generated') or ''),
                  f'{pq.get("generated")} → {cq.get("generated")}')
        else:
            r.add('G8', 'label queue comparison', True, 'no published queue yet', skipped=True)
    else:
        r.add('G8', 'label queue present', True, 'pending-labels.json not in this candidate', skipped=True)

    # ---- G7: extracted meaning, section by section -------------------------------
    changes = {'labels': {}, 'ema': {}, 'snapshots': []}
    cand_ledger, pub_ledger = load_ledger(cand), load_ledger(pub)
    for corpus, cdir, required in (('smpc', 'smpc-data', SMPC_REQUIRED), ('uspi', 'uspi-data', USPI_REQUIRED)):
        cpath, ppath = os.path.join(cand, cdir), os.path.join(pub, corpus)
        if not (os.path.isdir(ppath) and os.path.isdir(cpath)):
            r.add('G7', f'{corpus} sections compared', True, 'no corpus pair to compare', skipped=True)
            continue
        cfiles = {f for f in os.listdir(cpath) if f.endswith('.json')}
        pfiles = {f for f in os.listdir(ppath) if f.endswith('.json')}
        added, removed, updated = sorted(cfiles - pfiles), sorted(pfiles - cfiles), []
        drift, backwards, relabelled, source_moved_text_same, no_fingerprint = [], [], [], [], 0
        cled, pled = cand_ledger[corpus], pub_ledger[corpus]
        unprotected = []   # new or changed labels without a source fingerprint
        for f in sorted(pfiles & cfiles):
            try:
                pd_, cd_ = load(os.path.join(ppath, f)), load(os.path.join(cpath, f))
            except Exception:  # noqa: BLE001
                continue  # G5 already reports unreadable files
            ps, cs = pd_.get('sections') or {}, cd_.get('sections') or {}
            moved = [k for k in required if section_sha(ps.get(k)) != section_sha(cs.get(k))]
            # the published extract may be covered by the ledger published with it or by the
            # candidate's (an entry is bound to the extract's retrieval day / set ID + version)
            psha, csha = fingerprint(corpus, pd_, pled.get(f[:-5]), cled.get(f[:-5])), fingerprint(corpus, cd_, cled.get(f[:-5]))
            if psha and csha and psha.startswith('full:') != csha.startswith('full:'):
                psha = None   # fingerprints of different kinds say nothing about each other
            name = label_name(cd_, f)
            if moved and not csha:
                unprotected.append(name)
            if moved:
                updated.append({'file': f, 'name': name, 'sections': moved, 'effective': [pd_.get('effective') or pd_.get('retrieved'), cd_.get('effective') or cd_.get('retrieved')]})
            if psha and csha:
                if psha == csha and set(moved) - withheld(cd_):
                    drift.append(f'{name} ({"/".join(moved)})')
                elif psha != csha and not moved:
                    source_moved_text_same.append(name)
            else:
                no_fingerprint += 1
            pe, ce = pd_.get('effective'), cd_.get('effective')
            if pe and ce and ISO.match(pe) and ISO.match(ce) and ce < pe and pd_.get('match') == cd_.get('match'):
                # Within one label (set ID) a version never goes back. Moving from a
                # repackager's reprint to the manufacturer's own label (another set ID,
                # same application) may land on an older version date — listed, not failed.
                if pd_.get('splSetId') and cd_.get('splSetId') and pd_['splSetId'] != cd_['splSetId'] \
                        and (cd_.get('usApplication') == pd_.get('usApplication') or cd_.get('usLabeler')):
                    relabelled.append(f'{name} {pe}→{ce} ({cd_.get("usLabeler") or "manufacturer, unharmonised at openFDA"})')
                else:
                    backwards.append(f'{name} {pe}→{ce}')
        both = len(pfiles & cfiles)
        share = len(updated) / both if both else 0.0
        r.add('G7', f'{corpus} no parser drift (same source, different sections)', len(drift) <= a.max_parser_drift,
              f'{len(drift)} labels (max {a.max_parser_drift}); {both - no_fingerprint} of {both} compared by source fingerprint, {no_fingerprint} could not be: {"; ".join(drift[:8])}')
        # Coverage: the drift check above only sees labels that have a fingerprint on both sides.
        own = led = 0
        without = []
        for f in sorted(cfiles):
            try:
                d_ = load(os.path.join(cpath, f))
            except Exception:  # noqa: BLE001
                continue
            if not fingerprint(corpus, d_, cled.get(f[:-5])):
                without.append(label_name(d_, f))
                if f in added:
                    unprotected.append(label_name(d_, f))
            elif d_.get('sourceSha') and (corpus == 'smpc' or d_.get('shaScope') == 'label' or not ledger_sha(corpus, d_, cled.get(f[:-5]))):
                own += 1
            else:
                led += 1
        pub_without = 0
        for f in pfiles:
            try:
                pub_without += 0 if fingerprint(corpus, load(os.path.join(ppath, f)), pled.get(f[:-5])) else 1
            except Exception:  # noqa: BLE001
                pass
        r.add('G7', f'{corpus} source fingerprints: none missing on a new or changed label, coverage not falling',
              not unprotected and len(without) <= pub_without,
              f'{len(cfiles) - len(without)} of {len(cfiles)} labels fingerprinted (own {own}, verified ledger {led}); without {len(without)} (published release: {pub_without})'
              + (f'; new/changed without: {", ".join(unprotected[:8])}' if unprotected else '')
              + (f'; without: {", ".join(without[:8])}' if without else ''))
        fingerprints = {'total': len(cfiles), 'own': own, 'ledger': led, 'without': without[:200], 'comparedBySource': both - no_fingerprint, 'notComparable': no_fingerprint}
        if corpus == 'uspi':
            r.add('G7', 'US label version never goes backwards', not backwards, f'{len(backwards)}: {"; ".join(backwards[:8])}')
        r.add('G7', f'{corpus} corpus-wide change stays below {int(a.max_changed_share * 100)}%', share <= a.max_changed_share,
              f'{len(updated)} of {both} labels changed a required section ({share:.0%}); added {len(added)}, removed {len(removed)}')
        if relabelled:
            print(f'[note] {corpus}: {len(relabelled)} labels moved to another label of the same product with an older version date (reprint → manufacturer): {"; ".join(relabelled[:8])}')
        if source_moved_text_same:
            print(f'[note] {corpus}: {len(source_moved_text_same)} source documents changed without any required section moving — check the extractor: {", ".join(source_moved_text_same[:8])}')
        changes['labels'][corpus] = {'added': added, 'removed': removed, 'updated': updated, 'sourceChangedTextSame': source_moved_text_same, 'parserDrift': drift, 'versionBackwards': backwards, 'relabelled': relabelled, 'fingerprints': fingerprints}

    # ---- G9: whose label is it ---------------------------------------------------
    if isinstance(cand_json.get('ema-medicines.json'), dict) and os.path.isdir(os.path.join(cand, 'smpc-data')):
        def identities(ema, directory, ledger):
            twice, by_state, wrong, by_num = eu_registration.reissued(ema), {}, [], {}
            for m in ema.get('authorised') or []:
                slug = re.sub(r'-previously-.*$', '', str(m.get('url') or '').split('/EPAR/')[-1].strip()).lower()
                if not os.path.exists(os.path.join(directory, f'{slug}.json')):
                    continue
                state, why = eu_registration.judge_extract(m, directory, slug, ledger, twice)
                by_state[state] = by_state.get(state, 0) + 1
                by_num[m.get('num')] = m
                if state in eu_registration.BAD:
                    wrong.append(f'{m.get("n")}: {why}')
            return by_state, wrong, by_num
        ema_c, ema_p = cand_json['ema-medicines.json'], pub_json.get('ema-medicines.json')
        states, wrong, by_num = identities(ema_c, os.path.join(cand, 'smpc-data'), cand_ledger)
        r.add('G9', 'EU labels: none belongs to another authorisation', not wrong,
              f'{states.get("match", 0)} of {sum(states.values())} labels name the medicine\'s own EU number in section 8, {states.get("unknown", 0)} could not be checked, {len(wrong)} wrong'
              + (f': {"; ".join(wrong[:5])}' if wrong else ''))
        serial = eu_registration.serial
        swapped = [e.get('id') for e in (cand_json.get('pending-labels.json') or {}).get('entries') or []
                   if e.get('jurisdiction') == 'EMA' and e.get('status') == 'LABEL_VERIFIED' and (e.get('label') or {}).get('euNumber')
                   and (by_num.get(e.get('emaNumber')) or {}).get('eu') and serial(e['label']['euNumber']) != serial(by_num[e['emaNumber']]['eu'])]
        r.add('G9', 'label queue: verified EU entries rest on their own authorisation', not swapped, f'{len(swapped)}: {", ".join(swapped[:8])}')
        if isinstance(ema_p, dict) and os.path.isdir(os.path.join(pub, 'smpc')):
            before = identities(ema_p, os.path.join(pub, 'smpc'), pub_ledger)[0]
            known = lambda d: sum(1 for m in d.get('authorised') or [] if m.get('eu'))  # noqa: E731
            # Falling coverage is worth a look, not worth a frozen app: labels whose
            # section 8 cannot be read, names the register changed. A collapse is a bug.
            m0, m1, k0, k1 = before.get('match', 0), states.get('match', 0), known(ema_p), known(ema_c)
            if m1 < m0 - 20 or k1 < k0 - 20:
                print(f'::warning::EU label identity: fewer labels can be checked than in the published release (section 8 matches {m0} → {m1}, known numbers {k0} → {k1})')
            r.add('G9', 'EU registration numbers: coverage has not collapsed', m1 >= 0.5 * m0 and k1 >= 0.5 * k0,
                  f'labels naming their own number {m0} → {m1}; labels not checkable {before.get("unknown", 0)} → {states.get("unknown", 0)}; medicines with a known number {known(ema_p)} → {known(ema_c)} of {len(ema_c.get("authorised") or [])}')

    # ---- G10: no scrambled text ---------------------------------------------------
    scrambled = []
    for cdir in ('smpc-data', 'uspi-data'):
        for f in sorted(os.listdir(os.path.join(cand, cdir))) if os.path.isdir(os.path.join(cand, cdir)) else []:
            try:
                names = scrambled_sections(load(os.path.join(cand, cdir, f)).get('sections')) if f.endswith('.json') else []
            except Exception:  # noqa: BLE001
                continue  # G5 already reports unreadable files
            if names:
                scrambled.append(f'{cdir}/{f[:-5]} {"/".join(names)}')
    for m in (cand_json.get('ema-medicines.json') or {}).get('authorised') or []:
        if scrambled_sections({'ind': m.get('ind')}):
            scrambled.append(f'ema-medicines {m.get("n")}')
    r.add('G10', 'no scrambled passage in any label text', not scrambled, f'{len(scrambled)}: {"; ".join(scrambled[:8])}')

    # EMA catalogue: which medicines came, went or moved between lists
    ce_, pe_ = cand_json.get('ema-medicines.json'), pub_json.get('ema-medicines.json')
    if isinstance(ce_, dict) and isinstance(pe_, dict):
        for lst in ('authorised', 'pipeline', 'gone'):
            cm = {ema_key(x): x for x in ce_.get(lst) or [] if isinstance(x, dict)}
            pm = {ema_key(x): x for x in pe_.get(lst) or [] if isinstance(x, dict)}
            changes['ema'][lst] = {'added': sorted(f'{cm[k].get("n")} ({cm[k].get("inn")})' for k in cm.keys() - pm.keys()),
                                   'removed': sorted(f'{pm[k].get("n")} ({pm[k].get("inn")})' for k in pm.keys() - cm.keys())}
        changes['ema']['reportDate'] = [pe_.get('generated'), ce_.get('generated')]
    for f in SNAPSHOTS:
        if f in cand_json and f in pub_json and json.dumps(cand_json[f], sort_keys=True) != json.dumps(pub_json[f], sort_keys=True):
            changes['snapshots'].append(f)

    status = 'FAIL' if r.failed else 'pass'
    if a.changes:
        write_changes_md(a.changes, changes, status, r, a)
    report = {'checkedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'), 'candidate': os.path.abspath(cand),
              'published': a.published_ref or os.path.abspath(pub), 'status': status, 'gates': r.gates, 'changes': changes}
    if a.report:
        with open(a.report, 'w', encoding='utf-8') as f:
            json.dump(report, f, indent=1)
    print(f'validation {status}: {len(r.failed)} failing of {len(r.gates)} gates')
    sys.exit(1 if r.failed else 0)


if __name__ == '__main__':
    main()
