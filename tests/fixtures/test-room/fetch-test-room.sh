#!/usr/bin/env bash
# Rebuild the family test room and check every source file's sha256.
# Usage: fetch-test-room.sh <empty output dir> [manifest]   (needs git, python3, soffice)
# SEC_USER_AGENT: sec.gov requires an identifying User-Agent; set your own contact string.
set -euo pipefail
OUT=${1:?output dir}
HERE=$(cd "$(dirname "$0")" && pwd)
MAN=${2:-$HERE/test-room-manifest.tsv}
UA=${SEC_USER_AGENT:-"Punchlist research tool noreply@example.com"}
COMMIT=88864e665c5afe29f07e0a300a3757eca3a0480b
REPO=$(cd "$(git -C "$HERE" rev-parse --show-toplevel)" && pwd -P)
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd -P)
case "$OUT/" in "$REPO"/*) echo "output dir must be outside the repo" >&2; exit 2;; esac
mkdir -p "$OUT/room" "$OUT/src"
# 1. Harvey LAB "media-recap" data room (MIT), one sparse clone at a pinned commit.
git clone -q --filter=blob:none --no-checkout https://github.com/harveyai/harvey-labs.git "$OUT/src/harvey"
git -C "$OUT/src/harvey" sparse-checkout set --cone tasks/diligence/media-recap/documents
git -C "$OUT/src/harvey" checkout -q "$COMMIT"
cp -R "$OUT/src/harvey/tasks/diligence/media-recap/documents/." "$OUT/room/"
# 2. EDGAR S-1 / S-1/A main documents, then Word (and 6 PDF) copies.
mkdir -p "$OUT/src/edgar"
export OUT UA MAN
python3 - <<'PY'
import csv, hashlib, os, subprocess, sys, time, urllib.error, urllib.request
out, ua, man = os.environ['OUT'], os.environ['UA'], os.environ['MAN']
bad = 0
for row in csv.DictReader(open(man), delimiter='\t'):
    path, sha, kind = row['path_in_room'], row['sha256'], row['kind']
    if kind == 'harvey':
        data = open(os.path.join(out, 'room', path), 'rb').read()
    else:
        req = urllib.request.Request(row['source_url'], headers={'User-Agent': ua})
        for attempt in range(4):  # sec.gov and proxies return transient 5xx; retry with a growing pause
            time.sleep(0.25 + 3 * attempt)
            try:
                data = urllib.request.urlopen(req, timeout=60).read()
                break
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt == 3:
                    raise
        html = os.path.join(out, 'src', 'edgar', hashlib.sha1(path.encode()).hexdigest() + '.htm')
        open(html, 'wb').write(data)
        dest = os.path.join(out, 'room', os.path.dirname(path))
        os.makedirs(dest, exist_ok=True)
        subprocess.run(['soffice', '--headless', '--convert-to', 'docx:MS Word 2007 XML', '--outdir', dest, html],
                       check=True)  # soffice output stays on the terminal
        os.replace(os.path.join(dest, os.path.basename(html)[:-4] + '.docx'), os.path.join(out, 'room', path))
    if hashlib.sha256(data).hexdigest() != sha:
        bad += 1
        print('HASH MISMATCH', path, file=sys.stderr)
import json
key = json.load(open(os.path.join(os.path.dirname(man), 'test-room-answer-key.json')))
for fam in key['families']:
    for v in fam['versions']:
        if 'rendition' in v:
            p = os.path.join(out, 'room', v['path'])
            subprocess.run(['soffice', '--headless', '--convert-to', 'pdf', '--outdir', os.path.dirname(p), p],
                           check=True)  # soffice output stays on the terminal
print('files:', sum(len(f) for _, _, f in os.walk(os.path.join(out, 'room'))), 'hash mismatches:', bad)
sys.exit(1 if bad else 0)
PY
cp "$(dirname "$MAN")/test-room-answer-key.json" "$OUT/answer-key.json"
echo "room: $OUT/room  key: $OUT/answer-key.json"
