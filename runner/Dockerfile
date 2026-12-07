# The image of a verify sandbox: Docker (daemon, compose, buildx), git and verify itself, which runs the local
# environment inside.
FROM docker:28-dind
RUN apk add --no-cache bash git e2fsprogs curl coreutils tar libstdc++ libgcc
COPY verify-runner /usr/local/bin/verify-runner
COPY verify /usr/local/bin/verify
