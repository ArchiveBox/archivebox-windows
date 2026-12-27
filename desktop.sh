#!/bin/bash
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
# The browser and native transport reach the same loopback port. A single
# CSRF origin would also become the implicit BASE_URL on every remote device.
export BASE_URL="" ALLOWED_HOSTS="archivebox.localhost,127.0.0.1${2:+,$2}"
export CSRF_TRUSTED_ORIGINS="$1,http://127.0.0.1:${1##*:}"
export SERVER_SECURITY_MODE=safe-onedomain-nojsreplay CHROME_PAGE_READY_TIMEOUT_MS=30000
export SEARCH_BACKEND_ENGINE=ripgrep SEARCH_BACKEND_SONIC_ENABLED=False

plugins=(/venv/lib/python*/site-packages/abx_plugins/plugins)
# Forcing hundreds of offscreen images through the emulated CPU during
# navigation can starve the page's deferred scripts. Let Chrome load those
# images during scrolling and respect reduced motion during capture.
CHROME_ARGS=$(node -p '
    const args = require(process.argv[1]).properties.CHROME_ARGS.default;
    // Reuse unchanged tiles during scroll and live previews on both guests.
    const omit = new Set(["--disable-lazy-loading", "--autoplay-policy=no-user-gesture-required",
        "--disable-gesture-requirement-for-media-playback", "--disable-skia-runtime-opts",
        "--disable-partial-raster"]);
    JSON.stringify(args.filter(arg => !omit.has(arg)))
' "${plugins[0]}/chrome/config.json")
export CHROME_ARGS
if [[ ${3:-} == wsl ]]; then
    # Native Chromium can choose its own raster thread count. Wait for
    # each rendered frame plus a minimum dwell between scrolls, keeping
    # the same scroll distance, expansion and pending-request checks.
    export CHROME_ARGS_EXTRA='["--disable-gpu","--autoplay-policy=user-gesture-required","--force-prefers-reduced-motion"]'
    export INFINISCROLL_SCROLL_DELAY=500
    # LiteParse pins each native parser to one worker. Process independent
    # documents together, bounding the number of decoded images in memory.
    cpus=$(nproc)
    if (( cpus > 2 )); then
        export LITEPARSE_PARALLEL_WORKERS=$((cpus > 4 ? 4 : cpus))
    fi
else
    # Keep the one slot through hashing. urls-all-at-once frees it when
    # Chrome closes, so the next browser competes with saved-file hooks
    # for the emulated CPUs before the first snapshot has finished.
    export CRAWL_ALGORITHM=urls-one-by-one CRAWL_MAX_CONCURRENT_SNAPSHOTS=1
    # Muted videos still autoplay with user-gesture-required. On emulated
    # CPUs, give capture hooks and their result writers priority over
    # continuous decoding and painting, even when the tab stays visible.
    # The Linux zygote bypasses --gpu-launcher, leaving the compositor
    # at normal priority. Even with one decoder thread the compositor
    # and each renderer have their own workers. Share one virtual CPU
    # between them so a looping video leaves room for the capture hooks.
    export CHROME_ARGS_EXTRA='["--disable-gpu","--no-zygote","--video-threads=1","--num-raster-threads=1","--renderer-cmd-prefix=/usr/bin/taskset -c 0 /usr/bin/nice -n 8","--gpu-launcher=/usr/bin/taskset -c 0 /usr/bin/nice -n 8","--autoplay-policy=user-gesture-required","--force-prefers-reduced-motion"]'
fi
# The desktop disk includes the native binary from the same dev image.
export PATH="$ABXPKG_LIB_DIR/bash/opencode/bin:$PATH"
export OPENCODE_ENABLED=true
# Keep the desktop client on the ASGI worker that owns OpenCode. Other
# workers must probe the busy agent again on every inbound UI request.
export WEB_CONCURRENCY=1
