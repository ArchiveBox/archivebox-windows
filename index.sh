#!/bin/bash
set -eu
source /opt/archivebox/env.sh
cd "$HOME/data"
# Keep every SQLite operation (including temporary WAL and shared memory)
# on ext4. Only the closed, standalone database crosses the 9p boundary.
backup=$(mktemp "$PWD/tmp/index.XXXXXXXX")
trap 'rm -f "$backup" "$backup-wal" "$backup-shm"' EXIT
uv run --offline --no-project --python /venv/bin/python python - "$backup" <<'PY'
import sqlite3
import sys

source = sqlite3.connect("file:index.sqlite3?mode=ro", uri=True)
target = sqlite3.connect(sys.argv[1])
source.backup(target, pages=256)
if target.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
    raise RuntimeError("Could not finalize SQLite backup")
target.close()
source.close()
PY
cat "$backup" > /mnt/export/index.partial
wc -c < "$backup"
