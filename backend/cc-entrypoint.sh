#!/bin/sh
# Optional docker socket relay (see docker-sock-relay.js), then the backend. Without DOCKER_SOCK_RELAY nothing changes.
if [ -n "${DOCKER_SOCK_RELAY:-}" ] && [ -S "$DOCKER_SOCK_RELAY" ]; then
  ( while :; do node /app/docker-sock-relay.js "$DOCKER_SOCK_RELAY" /var/run/docker.sock; sleep 1; done ) &
  i=0; while [ ! -S /var/run/docker.sock ] && [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done
fi
exec node dist/index.js
