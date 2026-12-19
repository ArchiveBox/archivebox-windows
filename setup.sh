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
mkdir -p tmp
export TMP_DIR="$PWD/tmp"
# Reuse compiled JavaScript across plugin processes on the guest disk.
# Use the same desktop viewport for navigation, preview and screenshot.
# A 2000px tall canvas decodes several screens of images on every paint.
export CHROME_RESOLUTION=1440,900 SCREENSHOT_RESOLUTION=1440,900
# The emulated browser has to start its DevTools client, load the page
# and flush the navigation record before the screenshot hook can attach.
# Chrome caps page load at its own hook budget, so set both together.
export CHROME_TIMEOUT=180 CHROME_PAGELOAD_TIMEOUT=180 SCREENSHOT_TIMEOUT=180
# The live activity pane is about 360px wide.
export NODE_COMPILE_CACHE="$TMP_DIR/node-compile-cache"
export CHROME_SCREENCAST_SCALE=0.25
export BASE_URL="" ALLOWED_HOSTS="127.0.0.1${2:+,$2}" CSRF_TRUSTED_ORIGINS="$1"
export SERVER_SECURITY_MODE=safe-onedomain-nojsreplay CHROME_PAGE_READY_TIMEOUT_MS=30000
export SEARCH_BACKEND_ENGINE=ripgrep SEARCH_BACKEND_SONIC_ENABLED=False

plugins=(/venv/lib/python*/site-packages/abx_plugins/plugins)
# Forcing hundreds of offscreen images through the emulated CPU during
# navigation can starve the page's deferred scripts. Let Chrome load those
# images during scrolling and respect reduced motion during capture.
CHROME_ARGS=$(node -p '
    const args = require(process.argv[1]).properties.CHROME_ARGS.default;
    // Keep Skia CPU optimizations on the software rendering path.
    const omit = new Set(["--disable-lazy-loading", "--autoplay-policy=no-user-gesture-required",
        "--disable-gesture-requirement-for-media-playback", "--disable-skia-runtime-opts"]);
    JSON.stringify(args.filter(arg => !omit.has(arg)))
' "${plugins[0]}/chrome/config.json")
export CHROME_ARGS
if [[ ${3:-} == wsl ]]; then
    # Native Chromium can choose its own raster thread count. Wait for
    # each rendered frame plus a minimum dwell between scrolls, keeping
    # the same scroll distance, expansion and pending-request checks.
    export CHROME_ARGS_EXTRA='["--disable-gpu","--autoplay-policy=user-gesture-required","--force-prefers-reduced-motion"]'
    export INFINISCROLL_SCROLL_DELAY=750
else
    export CHROME_ARGS_EXTRA='["--disable-gpu","--num-raster-threads=1","--autoplay-policy=user-gesture-required","--force-prefers-reduced-motion"]'
fi
# The desktop disk includes the native binary from the same dev image.
export PATH="$ABXPKG_LIB_DIR/bash/opencode/bin:$PATH"
export OPENCODE_ENABLED=true
# Keep the desktop client on the ASGI worker that owns OpenCode. Other
# workers must probe the busy agent again on every inbound UI request.
export WEB_CONCURRENCY=1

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
