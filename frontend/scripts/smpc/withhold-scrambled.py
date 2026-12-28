#!/usr/bin/env python3
"""Withhold scrambled sections of stored EU and US labels (what and why: scrambled.mjs).

Gate G10 stops a release that carries scrambled text. One such label must not
freeze the app, so both jobs run this before the gates: the affected sections are
emptied and marked `missing` with the reason (`withheld`); the app then points to
the official label. Stray control characters in readable text are only cleaned. extract-all.mjs looks for a readable Commission annex every
week. More than LIMIT labels at once are a fault of ours: nothing is touched and
G10 stops the release.

  python3 frontend/scripts/smpc/withhold-scrambled.py [--frontend DIR]
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from scrambled import clean_sections, scrambled_sections, withhold  # noqa: E402

LIMIT = 5     # as MAX_NEW_WITHHELD in validate-release.py


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--frontend', default=os.path.dirname(os.path.dirname(HERE)))
    a = ap.parse_args()
    found, cleaned = [], []
    for corpus in ('smpc-data', 'uspi-data'):
        d = os.path.join(a.frontend, corpus)
        for f in sorted(os.listdir(d)) if os.path.isdir(d) else []:
            if not f.endswith('.json'):
                continue
            try:
                with open(os.path.join(d, f), encoding='utf-8') as h:
                    doc = json.load(h)
            except (OSError, ValueError):
                continue                      # gate G5 reports unreadable files
            names = scrambled_sections(doc.get('sections'))
            if names:
                found.append((f'{corpus}/{f}', doc, names))
            elif isinstance(doc.get('sections'), dict) and clean_sections(doc['sections']) != doc['sections']:
                cleaned.append((f'{corpus}/{f}', doc))
    def write(path, doc):
        with open(os.path.join(a.frontend, path), 'w', encoding='utf-8') as h:
            json.dump(doc, h, separators=(',', ':'), ensure_ascii=False)

    for path, doc in cleaned:
        write(path, {**doc, 'sections': clean_sections(doc['sections'])})
        print(f'{path}: stray control characters cleaned')
    if len(found) > LIMIT:
        print(f'::error::{len(found)} labels with scrambled text (limit {LIMIT}) — too many to be real, nothing withheld; '
              f'gate G10 will stop the release: {", ".join(x[0] for x in found[:12])}')
        return
    for path, doc, names in found:
        write(path, {**doc, 'sections': withhold(doc['sections'], names)})
        print(f'::warning::{path}: section(s) {", ".join(names)} withheld — scrambled in the source document')
    if not found:
        print('withhold-scrambled: no scrambled passage in any stored label')


if __name__ == '__main__':
    main()
