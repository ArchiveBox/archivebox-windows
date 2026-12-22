#!/bin/bash
set -euo pipefail
# Docker's isolated network can reach only the proxy relay. Use the
# same trust root in Chromium, Python, Node, curl and wget.
ca=/proxy.crt
export HTTPS_PROXY=http://127.0.0.1:8123
socat TCP-LISTEN:8123,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/relay/proxy &
mkdir -p "$HOME/.pki/nssdb"
certutil -N --empty-password -d "sql:$HOME/.pki/nssdb"
certutil -A -d "sql:$HOME/.pki/nssdb" -n archivebox-proxy -t 'C,,' -i "$ca"
export HTTP_PROXY=$HTTPS_PROXY http_proxy=$HTTPS_PROXY https_proxy=$HTTPS_PROXY
export NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1
export SSL_CERT_FILE=$ca CURL_CA_BUNDLE=$ca REQUESTS_CA_BUNDLE=$ca NODE_EXTRA_CA_CERTS=$ca NODE_USE_ENV_PROXY=1
export WGETRC=/tmp/wgetrc
echo "ca_certificate = $ca" > "$WGETRC"
CHROME_ARGS_EXTRA=$(jq -c --arg proxy "--proxy-server=$HTTPS_PROXY" '. + [$proxy]' <<< "${CHROME_ARGS_EXTRA:-[]}")
export CHROME_ARGS_EXTRA
curl -fsS --noproxy '' https://archivebox-proxy.localhost/health
archivebox add --depth=0 --tag=hn "$1"
