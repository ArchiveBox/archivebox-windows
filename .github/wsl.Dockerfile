ARG ARCHIVEBOX_IMAGE=archivebox/archivebox:dev
FROM ${ARCHIVEBOX_IMAGE} AS guest
ARG ARCHIVEBOX_VERSION
ENV ARCHIVEBOX_DESKTOP=1
USER root
# Run the same offline provisioning and launch plan checks as the ARM64
# desktop image. WSL supplies init, and the server user never needs sudo.
COPY --from=unkernel image-env.sh /opt/archivebox/env.sh
COPY --from=unkernel provision-image.sh /tmp/provision-image.sh
RUN mkdir -p /home/user /etc/sudoers.d && touch /etc/sudoers.d/kw-user && \
    bash /tmp/provision-image.sh && rm /etc/sudoers.d/kw-user /sbin/init
# Prepare the optional capture tools' launch plans offline as well. These
# switches apply only to the image build, leaving user preferences intact.
RUN --network=none sudo -Hu user env MEGA_ENABLED=true OPENTIMESTAMPS_ENABLED=true TLSNOTARY_ENABLED=true \
    PDF_ENABLED=true OPENDATALOADER_ENABLED=true bash /tmp/provision-image.sh check 1 wsl && rm /tmp/provision-image.sh
COPY setup.sh desktop.sh index.sh /mnt/archivebox/

FROM debian:trixie-slim AS bindfs
# bindfs uses pwrite with the offset supplied by FUSE. On Linux O_APPEND
# overrides that offset, making DrvFS choose EOF a second time. Use the
# kernel's offsets for both newly created and existing files.
RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev make libfuse-dev pkg-config dpkg-dev && \
    apt-get source bindfs && cd bindfs-*/ && \
    test "$(grep -c 'int flags = fi->flags;' src/bindfs.c)" = 2 && \
    sed -i 's/int flags = fi->flags;/int flags = fi->flags \& ~O_APPEND;/' src/bindfs.c && \
    ./configure && make -j2 -C src && install -s src/bindfs /usr/local/bin/bindfs && \
    tar czf /usr/local/bindfs-source.tar.gz --exclude='*.o' --exclude=src/bindfs .
FROM debian:trixie-slim AS bootstrap
RUN apt-get update && apt-get install -y --no-install-recommends fuse libfuse2t64 iproute2 slirp4netns socat zstd && \
    rm -rf /var/lib/apt/lists/* && \
    printf '[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n' >/etc/wsl.conf

COPY --from=bindfs /usr/local/bin/bindfs /usr/local/bin/
COPY --from=bindfs /usr/local/bindfs-source.tar.gz /usr/local/share/
COPY wsl.sh /usr/local/bin/archivebox-wsl
FROM bootstrap AS pack
SHELL ["/bin/bash", "-eo", "pipefail", "-c"]
# Separate the WSL installation from the versioned server. A server update
# replaces only the packaged filesystem, never a user's ext4 home.
RUN --mount=from=bootstrap,target=/base --mount=from=guest,target=/guest \
    mkdir /out && tar -C /base -czf /out/wsl.tar.gz . && \
    tar -C /guest --exclude='./opt/archivebox/lib/cache/node' --exclude='./opt/archivebox/lib/cache/pnpm' \
        --exclude='./opt/archivebox/lib/cache/chromewebstore' -cf - . | zstd -T0 -5 -o /out/archivebox.tar.zst
FROM scratch
COPY --from=pack /out/ /
