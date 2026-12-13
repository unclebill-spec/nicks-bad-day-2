#!/usr/bin/env python3
"""Write precache.json from the files on disk.

The list is deterministic and has no cache-version string: sorted relative
paths, `./` first, only files that exist. It is the install boot set
(shell, icons, fonts, src, kit, art, and every audio file). docs/, tools/,
tests/, and refs/ are left out.

    python3 tools/gen-precache.py
    python3 tools/gen-precache.py --check
"""
import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'precache.json')
INCLUDE_DIRS = ('art', 'audio', 'fonts', 'icons', 'kit', 'src')
ROOT_FILES = ('app.webmanifest', 'index.html')
SKIP_DIRS = {'docs', 'tools', 'tests', 'refs', 'node_modules', '__pycache__', '.git'}
MUST = ('audio/music/title.mp3', 'audio/sfx/jump.wav', 'audio/music/music.json', 'index.html')


def build_urls():
    found = []
    for name in ROOT_FILES:
        if os.path.isfile(os.path.join(ROOT, name)):
            found.append(name)
    for folder in INCLUDE_DIRS:
        base = os.path.join(ROOT, folder)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(
                name for name in dirnames
                if name not in SKIP_DIRS and not name.startswith('.')
            )
            for filename in filenames:
                if filename.startswith('.'):
                    continue
                full = os.path.join(dirpath, filename)
                if not os.path.isfile(full):
                    continue
                rel = os.path.relpath(full, ROOT).replace(os.sep, '/')
                if rel.split('/', 1)[0] in SKIP_DIRS:
                    continue
                found.append(rel)
    if os.path.isfile(os.path.join(ROOT, 'index.html')):
        found.append('./')
    urls = sorted(set(found), key=lambda item: (item != './', item))
    missing = [rel for rel in MUST if rel not in urls]
    if missing:
        raise SystemExit('precache list missing ' + ', '.join(missing))
    return urls


def payload_text(urls):
    body = {
        'generated_by': 'tools/gen-precache.py',
        'urls': urls,
    }
    return json.dumps(body, indent=2) + '\n'


def main():
    parser = argparse.ArgumentParser(description='Generate or check precache.json')
    parser.add_argument('--check', action='store_true', help='fail if precache.json is stale')
    args = parser.parse_args()
    text = payload_text(build_urls())
    if args.check:
        if not os.path.isfile(OUT):
            print('precache.json is missing', file=sys.stderr)
            raise SystemExit(1)
        with open(OUT, encoding='utf-8') as fh:
            current = fh.read()
        if current != text:
            print('precache.json is stale; re-run tools/gen-precache.py', file=sys.stderr)
            raise SystemExit(1)
        print('precache.json is up to date (%d urls)' % len(json.loads(text)['urls']))
        return
    with open(OUT, 'w', encoding='utf-8') as fh:
        fh.write(text)
    urls = json.loads(text)['urls']
    print('wrote %d urls -> precache.json' % len(urls))


if __name__ == '__main__':
    main()
