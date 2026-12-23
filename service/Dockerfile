# Runs the service that scripts/build made. CI builds it once, tests it, and puts that same file in here.
#   docker build -f service/Dockerfile -t deja-vu-service build
FROM debian:12-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl libssl3 \
  && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 dejavu-service /usr/local/bin/dejavu-service
ENV DEJAVU_LISTEN_ADDRESS=0.0.0.0 DEJAVU_PORT=8080
EXPOSE 8080
USER nobody
ENTRYPOINT ["/usr/local/bin/dejavu-service"]
