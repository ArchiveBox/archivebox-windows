#!/bin/bash
set -euo pipefail
image="ghcr.io/archivebox/archivebox@$ARCHIVEBOX_DEV_DIGEST"
version=$(docker buildx imagetools inspect "$image" --format '{{json .Image.Config.Labels}}' | jq -er '."org.opencontainers.image.version"')
docker buildx build --build-arg ARCHIVEBOX_IMAGE="$image" --build-arg ARCHIVEBOX_VERSION="$version" \
    --build-context unkernel=../unkernel -f .github/wsl.Dockerfile --output "type=local,dest=$RUNNER_TEMP/guest" .
cd "$RUNNER_TEMP/guest"
sha256=$(sha256sum archivebox.tar.zst | cut -d' ' -f1)
jq -n --arg sha256 "$sha256" --arg version "$version" --arg image "archivebox/archivebox:dev@$ARCHIVEBOX_DEV_DIGEST" \
    '{version: $version, image: $image, sha256: $sha256}' > version.json
echo "sha256=$sha256" >> "$GITHUB_OUTPUT"
echo "bootstrap=$(sha256sum wsl.tar.gz | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"
