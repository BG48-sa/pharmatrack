#!/usr/bin/env python3
"""Take a stored SmPC out of the corpus when it belongs to another authorisation.

WHY (28.12.2026): gate G9 stops a release that carries such a label. That must not
freeze the whole app when ONE medicine is re-authorised under the same name: its
record gets a new EU number while the old authorisation's text is still stored.
The daily and the weekly job run this before the queue and the gates:
  * smpc-data/<slug>.json is deleted and its line leaves smpc-index.json;
  * smpc-index.json → rejected[slug] records state, reason, source URL and day
    (`storedWithdrawn`), from which label-reconciliation.py retracts the
    verification on the record; the medicine stays authorised, label pending;
  * the weekly extract-all.mjs looks for the right document, EMA's or the
    Commission's annex, for every authorised medicine without a label.
More than LIMIT within a week is not housekeeping but a fault of ours or a broken
source: nothing is touched and G9 stops the release.

  python3 frontend/scripts/smpc/withdraw-wrong-labels.py [--frontend DIR] [--today YYYY-MM-DD]
"""
import argparse
import datetime
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import eu_registration as reg  # noqa: E402

LIMIT = 5     # as MAX_NEW_RETRACTIONS in validate-release.py


def load(path, default=None):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--frontend', default=os.path.dirname(os.path.dirname(HERE)))
    ap.add_argument('--today', default=datetime.date.today().isoformat())
    a = ap.parse_args()
    data = os.path.join(a.frontend, 'smpc-data')
    index_path = os.path.join(a.frontend, 'smpc-index.json')
    ema, index = load(os.path.join(a.frontend, 'ema-medicines.json')), load(index_path)
    if not ema or not isinstance(index, dict):
        print('withdraw-wrong-labels: catalogue or label index unreadable — nothing done')
        return
    ledger, twice = load(os.path.join(a.frontend, 'label-fingerprints.json'), {}), reg.reissued(ema)
    stored = lambda slug: os.path.join(data, f'{slug}.json')  # noqa: E731
    wrong = {}
    for m in ema.get('authorised') or []:
        slug = re.sub(r'-previously-.*$', '', str(m.get('url') or '').split('/EPAR/')[-1].strip()).lower()
        if slug and os.path.exists(stored(slug)):
            state, why = reg.judge_extract(m, data, slug, ledger, twice)
            if state in reg.BAD:
                wrong[slug] = (m, state, why)
    rejected = index.get('rejected') or {}
    waiting = [s for s, r in rejected.items() if r.get('storedWithdrawn') and s not in wrong and not os.path.exists(stored(s))]
    week_ago = (datetime.date.fromisoformat(a.today) - datetime.timedelta(days=7)).isoformat()
    recent = [s for s, r in rejected.items() if r.get('storedWithdrawn') and s not in wrong and (r.get('since') or '') > week_ago]
    if not wrong:
        print(f'withdraw-wrong-labels: every stored label passes the identity check ({len(waiting)} withdrawn earlier still without a label)')
        return
    if len(wrong) + len(recent) > LIMIT:
        print(f'::error::{len(wrong)} stored EU labels look like another authorisation\'s document ({len(recent)} more withdrawn this week; limit {LIMIT}) — '
              f'too many to be real, nothing withdrawn; gate G9 will stop the release: {", ".join(sorted(wrong)[:12])}')
        return
    for slug, (m, state, why) in sorted(wrong.items()):
        doc = load(stored(slug), {})
        rejected[slug] = {'state': state, 'why': why, 'url': doc.get('url'), 'since': a.today, 'storedWithdrawn': True}
        (index.get('drugs') or {}).pop(slug, None)
        os.unlink(stored(slug))
        print(f'::warning::EU label withdrawn — {m.get("n")} ({m.get("num")}): {why}. The medicine stays listed, label pending.')
    index['rejected'] = rejected
    index['count'] = len(index.get('drugs') or {})
    with open(index_path, 'w', encoding='utf-8') as f:
        json.dump(index, f, separators=(',', ':'), ensure_ascii=False)


if __name__ == '__main__':
    main()
