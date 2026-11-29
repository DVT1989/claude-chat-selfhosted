#!/bin/sh
# claude-chat doctor: diagnose, repair and rollback from a separate helper container, so it keeps working when
# the backend (or Claude Code) is down. Logic: $P/ops/doctor.js. Run it from the host as: sh <projectdir>/backend/doctor.sh
#   doctor [--json]        diagnose (foreground)
#   doctor --fix           restart broken services, then roll back to last-good (detached, see doctor --log)
#   doctor --rollback [s]  put the :last-good images back (detached)
#   doctor --log           output of the last --fix/--rollback
P=${PROJECT_DIR:-$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' claude-chat-backend-1 2>/dev/null)}
[ -n "$P" ] || { [ -f /opt/claude-chat/docker-compose.yml ] && P=/opt/claude-chat; }
P=${P:-/volume1/docker/claude-chat}
LOG=$P/.doctor.log
NAME=claude-chat-doctor
if [ "$1" = "--log" ]; then cat "$LOG" 2>/dev/null || echo "Nog geen doctor --fix of --rollback gedaan."; exit 0; fi
# Image for the helper: last-good first (the newest build may be the broken one), then latest, then the running backend.
IMG=
for i in claude-chat-backend:last-good claude-chat-backend:latest; do
  docker image inspect "$i" >/dev/null 2>&1 && { IMG=$i; break; }
done
[ -n "$IMG" ] || IMG=$(docker inspect -f '{{.Config.Image}}' claude-chat-backend-1 2>/dev/null)
[ -n "$IMG" ] || { echo "Geen backend-image gevonden om de hulpcontainer mee te starten." >&2; exit 1; }
COMMON="--no-healthcheck -v ${DOCKER_SOCK_HOST:-/var/run/docker.sock}:/var/run/docker.sock -v $P:$P -w $P -e PROJECT_DIR=$P -e DOCTOR_IMAGE=$IMG -e DOCKER_API_VERSION=${DOCKER_API_VERSION:-1.43} --entrypoint node"
case " $* " in
  *" --fix "*|*" --rollback "*|*" --restart "*)
    if [ "$(docker inspect -f '{{.State.Running}}' $NAME 2>/dev/null)" = "true" ]; then echo "Er loopt al een doctor-actie. Bekijk: doctor --log" >&2; exit 1; fi
    docker rm -f $NAME >/dev/null 2>&1
    # The helper writes its own log; the backend (and this chat) may be restarted halfway.
    docker run -d --rm --name $NAME $COMMON --entrypoint sh "$IMG" -c "node $P/ops/doctor.js $* > $LOG 2>&1" >/dev/null \
      && echo "doctor gestart: $*. Voortgang: doctor --log (de chat kan even wegvallen bij een backend-herstart)" ;;
  *)
    exec docker run --rm --name "$NAME-diag" $COMMON "$IMG" "$P/ops/doctor.js" "$@" ;;
esac
