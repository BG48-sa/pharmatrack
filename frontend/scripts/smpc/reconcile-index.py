#!/usr/bin/env python3
"""Make smpc-index.json match smpc-data/ after two runs' label commits were joined
(push-data-commit.sh): every file listed once, no entry without a file, and the
record of a withdrawn label kept from whichever run withdrew it.

  python3 frontend/scripts/smpc/reconcile-index.py WINNER.json OTHER.json [--frontend DIR]
WINNER / OTHER: smpc-index.json of the label side and of the other run.
"""
import argparse
import json
import os


def load(path):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('winner')
    ap.add_argument('other')
    ap.add_argument('--frontend', default=os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    a = ap.parse_args()
    path, data = os.path.join(a.frontend, 'smpc-index.json'), os.path.join(a.frontend, 'smpc-data')
    if not os.path.isdir(data):
        return
    winner, other, now = load(a.winner), load(a.other), load(path)
    before = json.dumps(now, separators=(',', ':'), ensure_ascii=False)
    index = {**winner} if winner else {**now}
    files = {f[:-5] for f in os.listdir(data) if f.endswith('.json')}
    drugs = {k: v for k, v in (index.get('drugs') or {}).items() if k in files}
    for slug in sorted(files - set(drugs)):
        doc = load(os.path.join(data, f'{slug}.json'))
        drugs[slug] = {'brand': doc.get('brand'), 'inn': doc.get('inn')}
    # `now` carries what withdraw-wrong-labels.py has just written on the joined files
    rejected = {**{k: v for x in (other, now) for k, v in (x.get('rejected') or {}).items() if k not in files}, **(winner.get('rejected') or {})}
    index.update(drugs=drugs, count=len(drugs))
    index.pop('rejected', None)
    if rejected:
        index['rejected'] = rejected
    after = json.dumps(index, separators=(',', ':'), ensure_ascii=False)
    if after != before:
        with open(path, 'w', encoding='utf-8') as f:
            f.write(after)
    print(f'reconcile-index: {len(drugs)} labels, {len(rejected)} refused document(s) on record')


if __name__ == '__main__':
    main()
