# The image of a verify sandbox: Docker (daemon, compose, buildx), git, socat (the browser relay) and verify itself,
# which runs the local target inside.
FROM docker:28-dind
RUN apk add --no-cache bash git e2fsprogs curl coreutils tar libstdc++ libgcc socat
COPY verify-runner /usr/local/bin/verify-runner
COPY verify /usr/local/bin/verify
