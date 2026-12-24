#!/bin/sh
# Rebuild compose services from a detached helper container. By default the finished build is QUEUED (deploy queue,
# Settings > Beheer > Wijzigingen / the deploy button in the admin chat) and nothing restarts; --now restarts right away,
# --apply (used by the queue) restarts without building.
# The admin chat runs inside the backend container, so a plain `docker compose up -d --build backend`
# from here would kill itself halfway (old container stopped, new one never created).
# --no-deps: only the named services are recreated, never postgres/redis.
# Project dir: PROJECT_DIR if set, else the working dir docker compose recorded on the backend container
# (host path, same inside the container), else the legacy default.
P=${PROJECT_DIR:-$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' claude-chat-backend-1 2>/dev/null)}
P=${P:-/volume1/docker/claude-chat}
LOG=$P/.selfupdate.log
NAME=claude-chat-selfupdate

if [ "$1" = "--log" ]; then
  cat "$LOG" 2>/dev/null || echo "Nog geen selfupdate gedaan."
  exit 0
fi
if [ "$1" = "--status" ]; then
  P="$P" exec sh "$P/ops/status.sh"
fi
if [ "$1" = "--fixperms" ]; then
  shift; P="$P" exec sh "$P/ops/fixperms.sh" "$@"
fi
if [ "$1" = "--preview" ]; then
  # Built-but-not-deployed frontend next to live on port 15982 (see ops/preview.sh).
  shift
  P="$P" exec sh "$P/ops/preview.sh" "$@"
fi
if [ "$1" = "--rollback" ]; then
  # Put the :last-good images back (see doctor / RECOVERY.md). Runs from the doctor helper container.
  shift
  exec sh "$P/backend/doctor.sh" --rollback "$@"
fi
usage() {
  echo "Gebruik: selfupdate [-m \"korte titel\"] <backend|frontend|nginx|files|watchdog> [...]   bouwt en zet klaar voor uitrol (geen herstart)" >&2
  echo "         selfupdate --now [--force] <service...>   bouwt en herstart direct (alleen op uitdrukkelijk verzoek)" >&2
  echo "         selfupdate --log  of  selfupdate --rollback [service]" >&2
  echo "         selfupdate --status | --fixperms [--check] | --preview start|stop|status   gebouwde frontend bekijken op poort 15982 voor de uitrol" >&2
  exit 2
}
# --apply: restart without building (the deploy queue calls this, with --run <id> to record the duration).
MODE=queue; FORCE=0; RUN=""; TITLE=""; LIST=""
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;;
    --now) MODE=now ;;
    --apply) MODE=apply ;;
    --run) shift; RUN=$(printf '%s' "${1:-}" | tr -cd '0-9') ;;
    -m|--msg) shift; TITLE="${1:-}" ;;
    backend|frontend|nginx|files|watchdog) LIST="$LIST $1" ;;
    *) echo "Onbekende optie of service: $1" >&2; exit 2 ;;
  esac
  shift
done
LIST=${LIST# }
[ -z "$LIST" ] && usage
# Only the watchdog: no client sees a restart screen, so there is nothing to queue.
if [ "$MODE" = queue ]; then
  case " $LIST " in *" backend "*|*" frontend "*|*" nginx "*|*" files "*) ;; *) MODE=now ;; esac
fi
# Restarting the backend stops every Claude run in it, agents included. Warn unless --force (only when restarting now).
case " $LIST " in *" backend "*)
  if [ "$MODE" = now ] && [ $FORCE -eq 0 ]; then
    BUSY=$(docker exec -e EXCL="${CC_CONVERSATION_ID:-}" claude-chat-backend-1 sh -c 'curl -s -m 5 -H "x-internal-key: $INTERNAL_API_KEY" "http://127.0.0.1:4000/internal/active-agents?exclude=$EXCL"' 2>/dev/null \
      | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{for(const a of JSON.parse(d).agents)console.log("  - "+a.agentName+": "+a.task+" ("+a.minutes+" min bezig)")}catch{}})' 2>/dev/null)
    if [ -n "$BUSY" ]; then
      echo "Let op: deze agents zijn nog bezig en worden afgebroken als de backend herstart:" >&2
      echo "$BUSY" >&2
      echo "Wacht tot ze klaar zijn, of herstart toch met: selfupdate --now --force $LIST" >&2
      exit 3
    fi
  fi ;;
esac
if [ "$(docker inspect -f '{{.State.Running}}' $NAME 2>/dev/null)" = "true" ]; then
  echo "Er loopt al een selfupdate. Bekijk: selfupdate --log" >&2
  exit 1
fi
docker rm -f $NAME >/dev/null 2>&1

# The conversation that asked for a restart-now (set by the app in every Claude run). The restart notice
# passes it on, so after a backend restart that conversation continues by itself and checks the result.
CONV=$(printf '%s' "${CC_CONVERSATION_ID:-}" | tr -cd '0-9a-f-' | cut -c1-36)
[ "$MODE" = queue ] && CONVQ="$CONV"
[ "$MODE" != now ] && CONV=""

# queue: build, then queue (POST /internal/deploy-enqueue). The build never restarts anything and a failed build is never queued.
# now/apply: (build,) announce a countdown to every open client (POST /internal/restart-notice), wait, recreate the containers.
HELPER='{
  # report a failed build to the error collector (best effort; the backend may be down)
  apperr() {
    json=$(MSG="$1" DET="$(tail -n 8 '"$LOG"' 2>/dev/null)" node -e "console.log(JSON.stringify({source:\"build\",where:\"selfupdate\",message:process.env.MSG,detail:process.env.DET}))")
    docker exec -e BODY="$json" claude-chat-backend-1 sh -c "curl -s -m 5 -X POST -H \"x-internal-key: \$INTERNAL_API_KEY\" -H \"Content-Type: application/json\" -d \"\$BODY\" http://127.0.0.1:4000/internal/app-error" >/dev/null 2>&1 || true
  }
  echo "start $(date) ($MODE)"
  T0=$(date +%s)
  if [ "$MODE" = apply ] || docker compose build $SVCS; then
    # Build cache older than 3 days goes (each backend build leaves ~1.4 GB). Images, :last-good/:prev, volumes and data untouched; best effort.
    # Prune in its own detached container: never delays queueing and keeps running after this helper exits (a background job here would die with it).
    if [ "$MODE" != apply ] && [ "$(docker inspect -f "{{.State.Running}}" claude-chat-buildprune 2>/dev/null)" != "true" ]; then echo "build cache opruimen (ouder dan 72 uur) in claude-chat-buildprune"; docker run -d --rm --no-healthcheck --name claude-chat-buildprune -v "$SOCK":/var/run/docker.sock ${DOCKER_API_VERSION:+-e DOCKER_API_VERSION=$DOCKER_API_VERSION} --entrypoint timeout "$IMG" 900 docker builder prune -f --filter until=72h >/dev/null 2>&1 || true; fi
    if [ "$MODE" = queue ]; then
      json=$(node -e "console.log(JSON.stringify({services:process.env.SVCS,title:process.env.TITLE,conversationId:process.env.CONVQ}))")
      resp=$(docker exec -e BODY="$json" claude-chat-backend-1 sh -c "curl -s -m 10 -X POST -H \"x-internal-key: \$INTERNAL_API_KEY\" -H \"Content-Type: application/json\" -d \"\$BODY\" http://127.0.0.1:4000/internal/deploy-enqueue")
      id=$(printf "%s" "$resp" | node -e "let d=\"\";process.stdin.on(\"data\",c=>d+=c).on(\"end\",()=>{try{console.log(JSON.parse(d).id||\"\")}catch{console.log(\"\")}})")
      if [ -n "$id" ]; then echo "klaargezet voor uitrol (wachtrij #$id): $SVCS, niets herstart. Zet in de changelog: live nee (wachtrij #$id)"; echo "exit 0 $(date)"
      else echo "build gelukt maar klaarzetten mislukt ($resp): niets herstart. Herstart zo nodig met: selfupdate --now $SVCS"; echo "exit 1 $(date)"; fi
    else
      json=$(printf "{\"seconds\":%s,\"services\":\"%s\",\"conversationId\":\"%s\"}" "$WAIT" "$SVCS" "$CONV")
      docker exec -e BODY="$json" claude-chat-backend-1 sh -c "curl -s -m 5 -X POST -H \"x-internal-key: \$INTERNAL_API_KEY\" -H \"Content-Type: application/json\" -d \"\$BODY\" http://127.0.0.1:4000/internal/restart-notice" || true
      echo; echo "aankondiging verstuurd, herstart over ${WAIT}s"
      sleep "$WAIT"
      docker compose up -d --no-deps $SVCS
      rc=$?
      # a preview of the frontend is outdated once it is live
      case " $SVCS " in *" frontend "*) [ -f "$P/ops/preview.sh" ] && P="$P" sh "$P/ops/preview.sh" stop >/dev/null 2>&1 ;; esac
      OK=0; [ $rc -eq 0 ] && OK=1
      # Only when every healthcheck is green: write last-good.json and tag the images :last-good (previous one -> :prev).
      if [ $rc -eq 0 ] && [ -f "$P/ops/doctor.js" ]; then
        echo "wacht op groene healthchecks..."
        PROJECT_DIR="$P" node "$P/ops/doctor.js" --write-last-good --wait 240 || { OK=0; echo "healthchecks niet groen: last-good NIET bijgewerkt (herstel: doctor --fix)"; apperr "selfupdate: healthchecks niet groen na uitrol van $SVCS"; }
      fi
      if [ -n "$RUN" ]; then
        okj=true; [ $OK -eq 1 ] || okj=false
        docker exec claude-chat-backend-1 sh -c "curl -s -m 10 -X POST -H \"x-internal-key: \$INTERNAL_API_KEY\" -H \"Content-Type: application/json\" -d \"{\\\"runId\\\":$RUN,\\\"seconds\\\":$(( $(date +%s) - T0 )),\\\"ok\\\":$okj}\" http://127.0.0.1:4000/internal/deploy-done" >/dev/null 2>&1 || true
      fi
      echo "exit $rc $(date)"
    fi
  else
    echo "build mislukt, niets herstart en niets klaargezet"; echo "exit 1 $(date)"
    apperr "selfupdate: build mislukt voor $SVCS"
  fi
} > '"$LOG"' 2>&1'

IMG=$(docker inspect -f '{{.Config.Image}}' claude-chat-backend-1)
docker run -d --rm --no-healthcheck --name $NAME \
  -v ${DOCKER_SOCK_HOST:-/var/run/docker.sock}:/var/run/docker.sock \
  -v $P:$P -w $P \
  ${DOCKER_API_VERSION:+-e DOCKER_API_VERSION=$DOCKER_API_VERSION} \
  -e IMG="$IMG" -e SOCK="${DOCKER_SOCK_HOST:-/var/run/docker.sock}" -e P="$P" -e SVCS="$LIST" -e WAIT="${SELFUPDATE_WAIT:-10}" -e CONV="$CONV" -e CONVQ="${CONVQ:-}" -e MODE="$MODE" -e RUN="$RUN" -e TITLE="$TITLE" \
  --entrypoint sh "$IMG" \
  -c "$HELPER" >/dev/null \
  && if [ "$MODE" = queue ]; then echo "selfupdate gestart voor: $LIST. Bouwt en zet daarna klaar voor uitrol (geen herstart). Voortgang: selfupdate --log"; else echo "selfupdate gestart voor: $LIST ($MODE). Voortgang: selfupdate --log"; fi
