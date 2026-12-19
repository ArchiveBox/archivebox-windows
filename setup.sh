#!/bin/bash
set -eu
# Unkernel can recover from a damaged data disk by booting into RAM. Never
# start a collection there, since it would disappear when the window closes.
if [[ ${3:-} == wsl ]]; then
    [[ $(stat -f -c %T "$HOME") == ext2/ext3 ]] && mountpoint -q "$HOME" || exit 1
else
    grep -qx 'upper=data' /run/kw-base || { echo "Cannot mount the ArchiveBox data disk" >&2; exit 1; }
fi
source /opt/archivebox/env.sh
cd "$HOME/data"
mountpoint -q archive || { echo "Cannot mount the Windows archive folder" >&2; exit 1; }
source /mnt/archivebox/desktop.sh

# The packaged root is from ArchiveBox Live, but every user initializes an
# independent index. Never install the public demo accounts or its API key.
version=$(cat /opt/archivebox/version)
if [ ! -f index.sqlite3 ] || [ "$(cat .archivebox_version 2>/dev/null || true)" != "$version" ]; then
    echo 'ARCHIVEBOX_STARTUP Preparing your collection…'
    IFS= read -r username
    IFS= read -r password
    if [ ! -e index.sqlite3 ] && [ -z "$password" ]; then
        echo "Create an administrator for this collection." >&2
        exit 1
    fi
    # A restored Windows archive can contain complete snapshot exports
    # without a VM disk. Only rescan those on initial collection creation.
    restore=false
    if [ ! -e index.sqlite3 ] && compgen -G 'archive/users/*/snapshots/*/*/*/index.jsonl' > /dev/null; then
        restore=true
    fi
    ADMIN_USERNAME="$username" ADMIN_PASSWORD="$password" archivebox init
    unset username password
    if $restore; then
        echo 'ARCHIVEBOX_STARTUP Restoring snapshots…'
        archivebox update --rescan --migrate-only
    fi
    printf '%s\n' "$version" > .archivebox_version
fi
echo 'ARCHIVEBOX_SERVER_START'
exec archivebox server 127.0.0.1:5797
