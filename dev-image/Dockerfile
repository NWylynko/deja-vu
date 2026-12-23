# The image agents work in: ADM's coding image with every tool the checks need. It is public.
# Build it from the repository's root, then test it:
#
#   docker build -f dev-image/Dockerfile -t dejavu-dev-image .
#   dev-image/smoke-test dejavu-dev-image

# Go without its own tests: they contain sample private keys.
FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go
RUN find /usr/local/go/src \( -name testdata -type d -o -name '*_test.go' \) -prune -exec rm -r {} + \
 && rm /usr/local/go/src/crypto/x509/platform_root_key.pem

FROM ghcr.io/nwylynko/agentic-dev-machines/adm-code:sha-f8a26538e8e1@sha256:172df7fd1ec001cbc544ac2724e4836e4d2a574b9c747a6724588388f0c64573

# No database of its own: the tests start theirs. ssl-cert makes a private key when it is installed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang-16 libssl-dev postgresql-common \
 && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
 && echo 'create_main_cluster = false' >> /etc/postgresql-common/createcluster.conf \
 && apt-get install -y --no-install-recommends postgresql-18 \
 && rm /etc/ssl/private/ssl-cert-snakeoil.key /etc/ssl/certs/ssl-cert-snakeoil.pem \
 && rm -rf /var/lib/apt/lists/*

COPY --from=go /usr/local/go /usr/local/go

# The same release as .github/workflows/secret-scan.yml. e2e/dev-image.test.js compares them, and Go's and Postgres's.
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ADD --checksum=sha256:${GITLEAKS_SHA256} https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz /tmp/gitleaks.tar.gz
RUN mkdir /usr/share/doc/gitleaks \
 && tar -xzf /tmp/gitleaks.tar.gz --no-same-owner -C /usr/local/bin gitleaks \
 && tar -xzf /tmp/gitleaks.tar.gz --no-same-owner -C /usr/share/doc/gitleaks LICENSE \
 && rm /tmp/gitleaks.tar.gz

ENV BLOOD_CC=clang-16 \
    BLOOD_CACHE_DIR=/var/lib/adm-scratch/cache/blood \
    BLOOD_PKG_CACHE=/opt/deja-vu/blood-packages \
    POSTGRES_BIN=/usr/lib/postgresql/18/bin \
    GOPATH=/workspace/.adm/go \
    PATH=/workspace/.adm/go/bin:/usr/local/go/bin:$PATH

# Blood and its packages, outside ~ and /workspace, because a workspace's volume hides what the image
# has there. They belong to node, so that `scripts/blood pkg update` can add to them.
COPY scripts/blood /tmp/deja-vu/scripts/
COPY package.lock workspace.blood /tmp/deja-vu/
COPY command/package.blood /tmp/deja-vu/command/
COPY curl_fetch/package.blood /tmp/deja-vu/curl_fetch/
COPY service/package.blood /tmp/deja-vu/service/
RUN cd /tmp/deja-vu \
 && HOME=/tmp/deja-vu XDG_DATA_HOME=/opt XDG_CACHE_HOME=/tmp/deja-vu/cache scripts/blood pkg fetch \
 && rm -r /tmp/deja-vu \
 && chmod 755 /opt/deja-vu/blood-* \
 && chown -R node:node /opt/deja-vu
