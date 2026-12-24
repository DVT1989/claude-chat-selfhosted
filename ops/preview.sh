#!/bin/sh
# selfupdate --preview start|stop|status
# Draait het gebouwde maar nog niet uitgerolde frontend-image (claude-chat-frontend:latest) naast de live app,
# met een eigen nginx op poort ${PREVIEW_PORT:-15982}. API-verkeer gaat naar de live backend (zelfde database),
# dus alleen bedoeld om frontendwijzigingen te bekijken voor de uitrol. selfupdate stopt de preview na een uitrol.
P=${P:-/volume1/docker/claude-chat}
NET=claude-chat_claude-chat
FE=claude-chat-preview-frontend
NG=claude-chat-preview-nginx
PORT=${PREVIEW_PORT:-15982}
CONF="$P/nginx/preview.conf"

stop() {
  docker rm -f "$NG" "$FE" >/dev/null 2>&1
  rm -f "$CONF"
}

case "${1:-status}" in
  start)
    stop
    # zelfde omgeving als de live frontend (o.a. NEXTAUTH_SECRET), zonder die te tonen
    ENVF=$(mktemp); chmod 600 "$ENVF"
    docker inspect claude-chat-frontend-1 -f '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^(TZ|NODE_ENV|HOSTNAME|PORT|NEXTAUTH_URL|NEXTAUTH_SECRET)=' > "$ENVF"
    docker run -d --name "$FE" --network "$NET" --env-file "$ENVF" --memory 512m --restart no \
      --label claude-chat.preview=1 claude-chat-frontend:latest >/dev/null
    rc=$?; rm -f "$ENVF"
    [ $rc -eq 0 ] || { echo "preview-frontend starten mislukt"; exit 1; }
    sed "s/\"frontend:3000\"/\"$FE:3000\"/g" "$P/nginx/default.conf" > "$CONF"
    docker run -d --name "$NG" --network "$NET" -p "$PORT:80" --memory 64m --restart no \
      --label claude-chat.preview=1 -v "$CONF:/etc/nginx/conf.d/default.conf:ro" nginx:stable-alpine >/dev/null \
      || { echo "preview-nginx starten mislukt"; stop; exit 1; }
    i=0
    until docker exec "$FE" wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1; do
      i=$((i+3)); [ $i -ge 150 ] && { echo "preview-frontend niet gezond na 150s"; docker logs --tail 20 "$FE" 2>&1; exit 1; }
      sleep 3
    done
    echo "preview draait op poort $PORT (image $(docker image inspect -f '{{.Id}}' claude-chat-frontend:latest | cut -c8-19), live $(docker inspect -f '{{.Image}}' claude-chat-frontend-1 | cut -c8-19))"
    echo "bekijken: Browser (NAS) of LAN via http://<host>:$PORT ; stoppen: selfupdate --preview stop"
    ;;
  stop)
    stop; echo "preview gestopt" ;;
  status)
    if docker inspect -f '{{.State.Running}}' "$FE" 2>/dev/null | grep -q true; then
      echo "preview draait op poort $PORT, gestart $(docker inspect -f '{{.State.StartedAt}}' "$FE" | cut -c1-19)"
    else
      echo "geen preview actief"
    fi ;;
  *) echo "gebruik: selfupdate --preview start|stop|status"; exit 2 ;;
esac
