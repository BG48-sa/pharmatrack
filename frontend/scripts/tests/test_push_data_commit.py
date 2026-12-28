"""smpc/push-data-commit.sh with real git repositories: a label run and a daily run
that started from the same commit, pushed in either order. No network."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest

from _helpers import SCRIPTS_DIR

EPAR = 'https://www.ema.europa.eu/en/medicines/human/EPAR/'
SCRIPTS = ('push-data-commit.sh', 'reconcile-index.py', 'withdraw-wrong-labels.py', 'withhold-scrambled.py', 'eu_registration.py', 'scrambled.py')
OURS = 'EU/1/20/1000'


def dump(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, separators=(',', ':'))


def label(slug, text='old text', eu=OURS):
    return {'slug': slug, 'brand': slug.upper(), 'inn': 'x', 'url': f'https://e/{slug}.pdf', 'euNumbers': [eu], 'sections': {'4.1': {'text': text}, '4.2': {'text': 'Take 5 mg.'}}}


class PushTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.git(self.tmp, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
        base = self.clone('base')
        for f in SCRIPTS:
            os.makedirs(os.path.join(base, 'frontend/scripts/smpc'), exist_ok=True)
            shutil.copy(os.path.join(SCRIPTS_DIR, 'smpc', f), os.path.join(base, 'frontend/scripts/smpc', f))
        self.put(base, 'ema-medicines.json', {'generated': '1', 'gone': [], 'authorised': [{'n': s, 'num': s, 'eu': OURS, 'd': '2020-01-01', 'url': EPAR + s} for s in 'abcw']})
        for s in 'ab':
            self.put(base, f'smpc-data/{s}.json', label(s))
        self.put(base, 'smpc-data/w.json', label('w', eu='EU/1/19/900'))      # another authorisation's document
        self.put(base, 'uspi-data/u.json', label('u'))
        self.put(base, 'smpc-index.json', {'generated': 'old', 'drugs': {s: {'brand': s.upper(), 'inn': 'x'} for s in 'abw'}, 'count': 3})
        for f in ('uspi-index.json', 'label-fingerprints.json', 'freshness.json'):
            self.put(base, f, {'v': 'old'})
        self.commit(base, 'base')
        self.git(base, 'push', '-q', 'origin', 'HEAD:main')
        self.labels, self.daily = self.clone('labels'), self.clone('daily')     # both start here

    def git(self, cwd, *args, check=True):
        return subprocess.run(['git', *args], cwd=cwd, check=check, capture_output=True, text=True).stdout.strip()

    def clone(self, name):
        self.git(self.tmp, 'clone', '-q', 'origin.git', name)
        d = os.path.join(self.tmp, name)
        for k, v in (('user.name', 'bot'), ('user.email', 'bot@example.invalid'), ('commit.gpgsign', 'false')):
            self.git(d, 'config', k, v)
        self.git(d, 'checkout', '-q', '-B', 'main')
        return d

    def put(self, repo, name, data):
        dump(os.path.join(repo, 'frontend', name), data)

    def commit(self, repo, msg):
        self.git(repo, 'add', '-A')
        self.git(repo, 'commit', '-q', '-m', msg)

    def push(self, repo, mode):
        return subprocess.run(['bash', 'frontend/scripts/smpc/push-data-commit.sh', mode], cwd=repo, capture_output=True, text=True,
                              env={**os.environ, 'PUSH_RETRY_SLEEP': '0', 'PYTHONDONTWRITEBYTECODE': '1'})

    def label_run(self, w=None):
        """a refreshed, c new; w as given, else left alone."""
        self.put(self.labels, 'smpc-data/a.json', label('a', 'NEW text'))
        self.put(self.labels, 'smpc-data/c.json', label('c'))
        if w:
            self.put(self.labels, 'smpc-data/w.json', w)
        self.put(self.labels, 'smpc-index.json', {'generated': 'NEW', 'drugs': {s: {'brand': s.upper(), 'inn': 'x'} for s in 'abcw'}, 'count': 4, 'headOffset': 7})
        self.put(self.labels, 'label-fingerprints.json', {'v': 'NEW'})
        self.commit(self.labels, 'Refresh label texts')

    def daily_run(self):
        subprocess.run(['python3', 'frontend/scripts/smpc/withdraw-wrong-labels.py'], cwd=self.daily, check=True, capture_output=True, env={**os.environ, 'PYTHONDONTWRITEBYTECODE': '1'})
        self.assertFalse(os.path.exists(os.path.join(self.daily, 'frontend/smpc-data/w.json')))
        self.put(self.daily, 'freshness.json', {'v': 'DAILY'})
        self.commit(self.daily, 'Refresh bundled data')

    def main_tree(self):
        d = self.clone('check')
        out = {}
        for root, _, files in os.walk(os.path.join(d, 'frontend')):
            for f in files:
                if f.endswith('.json'):
                    with open(os.path.join(root, f), encoding='utf-8') as h:
                        out[os.path.relpath(os.path.join(root, f), os.path.join(d, 'frontend'))] = json.load(h)
        return out, self.git(d, 'log', '--format=%s').split('\n')

    def assert_joined(self, first, w_kept):
        tree, log = self.main_tree()
        self.assertEqual(sorted(log[:2]), ['Refresh bundled data', 'Refresh label texts'])
        self.assertEqual(log[1], first)
        idx = tree['smpc-index.json']
        files = sorted(k[10:-5] for k in tree if k.startswith('smpc-data/'))
        self.assertEqual(files, ['a', 'b', 'c'] + (['w'] if w_kept else []))
        self.assertEqual((sorted(idx['drugs']), idx['count']), (files, len(files)))
        self.assertEqual((idx['generated'], idx['headOffset'], tree['label-fingerprints.json']['v']), ('NEW', 7, 'NEW'))
        self.assertEqual(tree['smpc-data/a.json']['sections']['4.1']['text'], 'NEW text')
        self.assertEqual(tree['freshness.json']['v'], 'DAILY')
        self.assertEqual('w' in (idx.get('rejected') or {}), not w_kept)

    def test_label_run_pushes_last(self):
        self.label_run()
        self.daily_run()
        self.assertEqual(self.push(self.daily, 'daily').returncode, 0)
        r = self.push(self.labels, 'labels')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assert_joined('Refresh bundled data', w_kept=False)

    def test_daily_run_from_an_older_commit_pushes_last(self):
        self.label_run()
        self.daily_run()
        self.assertEqual(self.push(self.labels, 'labels').returncode, 0)
        r = self.push(self.daily, 'daily')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assert_joined('Refresh label texts', w_kept=False)

    def test_the_right_document_found_by_the_label_run_survives_the_daily_withdrawal(self):
        for order in ('labels last', 'daily last'):
            with self.subTest(order):
                self.setUp()
                self.label_run(w=label('w', 'the right one'))
                self.daily_run()
                runs = [(self.daily, 'daily'), (self.labels, 'labels')]
                for repo, mode in runs if order == 'labels last' else runs[::-1]:
                    r = self.push(repo, mode)
                    self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assert_joined('Refresh bundled data' if order == 'labels last' else 'Refresh label texts', w_kept=True)

    def test_main_not_moved_is_a_plain_push(self):
        self.label_run()
        head = self.git(self.labels, 'rev-parse', 'HEAD')
        self.assertEqual(self.push(self.labels, 'labels').returncode, 0)
        self.assertEqual(self.git(self.tmp + '/origin.git', 'rev-parse', 'main'), head)

    def test_a_push_that_never_succeeds_fails_loudly_and_leaves_a_clean_tree(self):
        self.label_run()
        self.daily_run()
        self.push(self.daily, 'daily')
        hook = os.path.join(self.tmp, 'origin.git/hooks/pre-receive')
        os.makedirs(os.path.dirname(hook), exist_ok=True)
        with open(hook, 'w', encoding='utf-8') as f:
            f.write('#!/bin/sh\nexit 1\n')
        os.chmod(hook, 0o755)
        head = self.git(self.labels, 'rev-parse', 'HEAD')
        r = self.push(self.labels, 'labels')
        self.assertEqual(r.returncode, 1)
        self.assertIn('::error::could not push', r.stdout)
        self.assertEqual(r.stdout.count('push attempt'), 3)
        self.assertEqual((self.git(self.labels, 'rev-parse', 'HEAD'), self.git(self.labels, 'status', '--porcelain')), (head, ''))


if __name__ == '__main__':
    unittest.main()
