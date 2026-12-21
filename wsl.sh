#!/bin/bash
set -euo pipefail
# This runs in a private mount and PID namespace in the app's own distro.
# Only the two selected Windows directories cross into the server root.
exec 9>/run/archivebox.lock
flock -n 9 || { echo 'Collection already running' >&2; exit 1; }
mkdir -p /run/drive /run/package /home/user/data/archive
chown 1000:1000 /home/user /home/user/data /home/user/data/archive
mount -t drvfs "${1:0:2}" /run/drive -o uid=1000,gid=1000
data="/run/drive${1:2}/data"
mount -t drvfs "${2:0:2}" /run/package -o ro
package="/run/package${2:2}"

# Keep the previous immutable root until extraction succeeds. The entire
# home (including personas, tmp, SQLite and its WAL) stays on the VHDX.
if [[ $(cat /server/.digest 2>/dev/null || true) != "$3" ]]; then
    echo 'ARCHIVEBOX_STARTUP Installing ArchiveBox…'
    rm -rf /incoming
    mkdir /incoming
    tar -I zstd -xf "$package/archivebox.tar.zst" -C /incoming
    test -x /incoming/venv/bin/archivebox
    printf '%s\n' "$3" >/incoming/.digest
    rm -rf /server
    mv /incoming /server
fi
umount /run/package
mkdir -p /server/{dev,proc,sys,run,tmp,mnt/export}
mount --bind /home/user /server/home/user
mkdir -p /run/archive
mount --bind "$data/archive" /run/archive
mount --bind "$data/.export" /server/mnt/export
umount /run/drive
# All writers share one Linux inode, so FUSE assigns append offsets
# under its inode lock. Keep unrelated files parallel. Large writes avoid
# splitting every PDF and WACZ into 4 KiB Windows requests. Check size
# and mtime on each open before downstream readers reuse cached pages.
# DrvFS synthesizes executable bits for ordinary NTFS files. Show the
# non-executable mode ArchiveBox requires up front, or every inventory
# tries to chmod each file across the VM boundary. Keep directory search.
bindfs --multithreaded --create-as-mounter --perms=fa-x \
    -o big_writes,auto_cache,ac_attr_timeout=0,negative_timeout=1,attr_timeout=5,entry_timeout=5 \
    /run/archive /server/home/user/data/archive
mount -t proc proc /server/proc
mount -t sysfs -o ro sysfs /server/sys
mount --rbind /dev /server/dev
mount -t tmpfs tmpfs /server/run
mount -t tmpfs -o mode=1777 tmpfs /server/tmp

# A separate network namespace keeps private address restrictions local
# to this server. Never change routes or firewall rules in other distros.
net=/run/archivebox.net
touch "$net"
unshare --net="$net" true
inside=(nsenter --net="$net")
mkfifo /server/run/ready
slirp4netns --mtu=65520 --configure --disable-host-loopback --ready-fd=3 --netns-type=path "$net" tap0 3>/server/run/ready &
read -r -n1 </server/run/ready
rm /server/run/ready
"${inside[@]}" ip link set lo up
# slirp uses a connected /24. Keep only the DNS forwarder and gateway
# reachable inside it and blackhole the remaining private destinations.
for cidr in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
    "${inside[@]}" ip route add unreachable "$cidr"
done
rm -f /server/etc/resolv.conf
echo 'nameserver 10.0.2.3' >/server/etc/resolv.conf
# WSL forwards only this loopback listener. The WPF host still owns
# opt-in Tailscale sharing and the externally visible address.
"${inside[@]}" socat UNIX-LISTEN:/server/run/http.sock,fork TCP4:127.0.0.1:5797 &
socat "TCP4-LISTEN:$4,bind=127.0.0.1,reuseaddr,fork" UNIX-CONNECT:/server/run/http.sock &

guest=("${inside[@]}" setpriv --no-new-privs chroot --userspec=1000:1000 --groups=1000 /server
       /usr/bin/env -i HOME=/home/user USER=user LOGNAME=user LANG=C.UTF-8
       PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /bin/bash)
IFS= read -r username
IFS= read -r password
# stdin remains a private control pipe. Its EOF also stops an orphaned server.
printf '%s\n%s\n' "$username" "$password" | "${guest[@]}" /mnt/archivebox/setup.sh "$5" "${6:-}" wsl &
pid=$!
unset username password
# Watch the server as well as stdin. If initialization fails, surface
# the exit immediately instead of blocking forever on the control pipe.
exec 8<&0
(
    while IFS= read -r command; do
        case "$command" in
            export)
                if bytes=$("${guest[@]}" /mnt/archivebox/index.sh); then
                    echo "ARCHIVEBOX_INDEX $bytes"
                else
                    echo "ARCHIVEBOX_INDEX failed"
                fi ;;
            stop) break ;;
        esac
    done
) <&8 &
control=$!
wait -n -p finished "$pid" "$control" || exit 1
[[ $finished == "$control" ]] || exit 1
# Flush and unmount the Linux view before syncing the backing Windows
# mount. Otherwise exiting the PID namespace kills its filesystem daemon.
trap 'echo "ArchiveBox shutdown failed at line $LINENO ($?)" >&2' ERR
kill -TERM "$pid"
wait "$pid" || { status=$?; [[ $status == 143 ]] || { echo "Server exit $status" >&2; exit "$status"; }; }
umount /server/home/user/data/archive
sync -f /run/archive
sync -f /home/user
