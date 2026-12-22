ARG IMAGE=ghcr.io/archivebox/archivebox:dev
FROM ${IMAGE}
RUN apt-get update -qq && apt-get install -y --no-install-recommends libnss3-tools socat
