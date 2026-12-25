# The image agents work in: ADM's coding image with every tool the checks need. It is public.
# Build it from the repository's root, then test it:
#
#   docker build -f dev-image/Dockerfile -t dejavu-dev-image .
#   dev-image/smoke-test dejavu-dev-image

# Go without its own tests: they contain sample private keys.
FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go
RUN find /usr/local/go/src \( -name testdata -type d -o -name '*_test.go' \) -prune -exec rm -r {} + \
 && rm /usr/local/go/src/crypto/x509/platform_root_key.pem

# Only rustc, cargo and the standard library.
FROM rust:1.100.1-slim-bookworm@sha256:47145dcd375f5f2a29b245a79009b5a341c6001cf42e9bff5f5e5ab9f4abf16a AS rust

FROM ghcr.io/nwylynko/agentic-dev-machines/adm-code:sha-93d2e7aa41bd@sha256:b3d34d0b36e6eb304cb7d52d3c66b677c244b5c156c67bc66b1461768dafe5e7

# No database of its own: the tests start theirs. ssl-cert makes a private key when it is installed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang-16 libssl-dev postgresql-common \
 && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
 && echo 'create_main_cluster = false' >> /etc/postgresql-common/createcluster.conf \
 && apt-get install -y --no-install-recommends postgresql-18 \
 && rm /etc/ssl/private/ssl-cert-snakeoil.key /etc/ssl/certs/ssl-cert-snakeoil.pem \
 && rm -rf /var/lib/apt/lists/*

COPY --from=go /usr/local/go /usr/local/go
COPY --from=rust --chown=node:node /usr/local/rustup /usr/local/rustup
COPY --from=rust --chown=node:node /usr/local/cargo/bin /usr/local/cargo/bin

ARG NEXTEST_VERSION=0.9.154
ARG NEXTEST_SHA256=4168dffaa1d41dd9490c7027e4f59fe654d0a139cebcc96bf418d42c7c4b0e31
ADD --checksum=sha256:a60eea817514531668d7e00765731449fe14d059d3249e0bc93b36de45f759f2 https://raw.githubusercontent.com/nextest-rs/nextest/cargo-nextest-${NEXTEST_VERSION}/LICENSE-APACHE /usr/share/doc/cargo-nextest/
ADD --checksum=sha256:79e1e84378f5cbb0fd3f7314e80d0a02cbb8454247cecee3326c512ed7234797 https://raw.githubusercontent.com/nextest-rs/nextest/cargo-nextest-${NEXTEST_VERSION}/LICENSE-MIT /usr/share/doc/cargo-nextest/
ADD --checksum=sha256:${NEXTEST_SHA256} https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${NEXTEST_VERSION}/cargo-nextest-${NEXTEST_VERSION}-x86_64-unknown-linux-gnu.tar.gz /tmp/nextest.tar.gz
RUN chmod 644 /usr/share/doc/cargo-nextest/* \
 && tar -xzf /tmp/nextest.tar.gz --no-same-owner -C /usr/local/cargo/bin cargo-nextest \
 && rm /tmp/nextest.tar.gz

# The same release as .github/workflows/secret-scan.yml. e2e/dev-image.test.js compares them,
# and those of the other tools that a workflow installs itself.
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ADD --checksum=sha256:${GITLEAKS_SHA256} https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz /tmp/gitleaks.tar.gz
RUN mkdir /usr/share/doc/gitleaks \
 && tar -xzf /tmp/gitleaks.tar.gz --no-same-owner -C /usr/local/bin gitleaks \
 && tar -xzf /tmp/gitleaks.tar.gz --no-same-owner -C /usr/share/doc/gitleaks LICENSE \
 && rm /tmp/gitleaks.tar.gz

# The release that action/start installs, so that agents' test results are recorded. e2e/dev-image.test.js
# compares them. In a folder of its own, which the tests of `dejavu` leave out of PATH.
ARG DEJAVU_VERSION=0.4.0
ARG DEJAVU_SHA256=395827622016a199f2de474291e7c2a73c5ca5454c64e5d008f170df4a301aaf
ADD --checksum=sha256:${DEJAVU_SHA256} --chmod=755 https://github.com/NWylynko/deja-vu/releases/download/v${DEJAVU_VERSION}/dejavu-linux-x64 /opt/dejavu/bin/dejavu

ENV BLOOD_CC=clang-16 \
    BLOOD_CACHE_DIR=/var/lib/adm-scratch/cache/blood \
    BLOOD_PKG_CACHE=/opt/deja-vu/blood-packages \
    POSTGRES_BIN=/usr/lib/postgresql/18/bin \
    GOPATH=/workspace/.adm/go \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/var/lib/adm-scratch/cache/cargo \
    CARGO_INSTALL_ROOT=/workspace/.adm/cargo \
    PATH=/workspace/.adm/cargo/bin:/workspace/.adm/go/bin:/usr/local/cargo/bin:/usr/local/go/bin:/opt/dejavu/bin:$PATH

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
