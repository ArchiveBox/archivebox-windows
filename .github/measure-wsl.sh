#!/bin/bash
set -euo pipefail
# The desktop capture has already sealed. Compare the real add CLI in two
# clean collections in the same guest, with the app's network and plugins.
# slirp's parent owns the private mount and PID namespaces.
for process in /proc/[0-9]*/comm; do
    if grep -qx slirp4netns "$process"; then
        supervisor=$(awk '/^PPid:/ {print $2}' "${process%/*}/status")
        break
    fi
done
exec nsenter -t "$supervisor" --mount --pid -- nsenter --net=/run/archivebox.net \
    setpriv --no-new-privs chroot --userspec=1000:1000 --groups=1000 /server \
    /usr/bin/env -i USER=user LOGNAME=user LANG=C.UTF-8 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    /bin/bash -seu -- "$1" <<'GUEST'
source /opt/archivebox/env.sh
export VIRTUAL_ENV=/venv
echo "CPUs: $(nproc), memory: $(grep MemTotal /proc/meminfo)"
# Count the launch contexts actually cached after the desktop capture.
# Keep credentials and per-user settings out of the benchmark log.
uv run --offline --no-project --python /venv/bin/python python - <<'PY'
import json, os
from collections import Counter
import abxpkg
from abxpkg.cli import _cached_records
for name in ("python3", "node"):
    counts = Counter()
    for record in _cached_records(os.environ["ABXPKG_LIB_DIR"], list(abxpkg.ALL_PROVIDER_NAMES), name):
        for plan in record.get("script_exec_plans", {}).values():
            context = json.loads(plan["run_context"])
            path = context["exec_env_inputs"]["PATH"]
            venv = context["base"]["abxpkg_env"].get("VIRTUAL_ENV")
            counts[("/run/kw/bin" in path, venv == "/venv")] += 1
    print(name, "plans by (Unkernel PATH, active venv)", counts)
PY
for storage in ext4 Windows; do
    (
        export HOME=$(mktemp -d /home/user/measure.XXXXXXXX)
        mkdir "$HOME/data"
        cd "$HOME/data"
        if [[ $storage == Windows ]]; then
            ln -s "$(mktemp -d /home/user/data/archive/measure.XXXXXXXX)" archive
        else
            mkdir archive
        fi
        source /mnt/archivebox/desktop.sh http://127.0.0.1:5797 '' wsl
        archivebox init >"$HOME/init.log" 2>&1 || { tail "$HOME/init.log"; exit 1; }
        echo "Archive on $storage ($(stat -Lf -c %T archive))"
        time archivebox add --depth=0 "$1" >add.log 2>&1 || { tail add.log; exit 1; }
        tail -4 add.log
        # Compare the same subprocesses on both filesystems. The script
        # basename and timings are enough, never print argv or environment.
        uv run --offline --no-project --python /venv/bin/python python - <<'PY'
from pathlib import Path
import sqlite3

db = sqlite3.connect('file:index.sqlite3?mode=ro', uri=True)
for script, start, duration, code in db.execute("""
SELECT json_extract(cmd, '$[0]') AS script,
       round((julianday(started_at) - julianday(min(started_at) OVER ())) * 86400000),
       round((julianday(ended_at) - julianday(started_at)) * 86400000), exit_code
FROM machine_process
WHERE script GLOB '*/on_Snapshot__*' OR script GLOB '*/on_CrawlSetup__*'
ORDER BY started_at
"""):
    print(f"{Path(script).name} {duration} ms (exit {code}) at +{start} ms")
db.close()
PY
        for snap in archive/users/*/snapshots/*/*/*; do
            test -s "$snap/screenshot/screenshot.png"
            test -s "$snap/hashes/hashes.sha256"
        done
    )
done
GUEST
