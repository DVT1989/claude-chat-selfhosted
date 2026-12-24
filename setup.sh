#!/usr/bin/env bash
# Claude Chat setup: detects the host (Synology DSM, QNAP, Unraid, TrueNAS SCALE, Ubuntu/Debian, Fedora/RHEL/Rocky,
# other Linux, macOS with Docker Desktop, WSL, VMs, Proxmox LXC), checks Docker (also rootless and Podman sockets),
# SELinux, permissions, ports and resources, shows a summary, asks only what is needed, then writes .env with random
# secrets, time zone, watchdog key/PIN, web push keys and a self-signed code signing certificate for the device agent.
# Optional questions: admin e-mail, Gmail 'Sign in with Google', watchdog alert mail via Microsoft 365.
# Re-running on an existing install only adds missing settings (backup .env.bak-*), it never changes set values.
#
#   ./setup.sh                      interactive
#   ./setup.sh https://chat.example.com          (old style: first argument = APP_URL)
#   ./setup.sh --yes --dir /opt/claude-chat --url http://10.0.0.5:15980 --port 15980 [--install-docker] [--start]
#   ./setup.sh --detect-only        only show what was detected (no changes, no questions)
#
# Flags: --dir PATH  --url URL  --port N  --yes|-y|--non-interactive  --install-docker  --no-install-docker
#        --start (run docker compose up -d --build at the end)  --detect-only|--dry-run  --help
set -eu

SRC_DIR=$(cd "$(dirname "$0")" && pwd)
ARG_DIR=""; ARG_URL=""; ARG_PORT=""; YES=0; INSTALL_DOCKER=ask; START=ask; DETECT_ONLY=0

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) ARG_DIR=${2:?--dir needs a path}; shift ;;
    --dir=*) ARG_DIR=${1#*=} ;;
    --url) ARG_URL=${2:?--url needs a value}; shift ;;
    --url=*) ARG_URL=${1#*=} ;;
    --port) ARG_PORT=${2:?--port needs a number}; shift ;;
    --port=*) ARG_PORT=${1#*=} ;;
    -y|--yes|--non-interactive) YES=1 ;;
    --install-docker) INSTALL_DOCKER=yes ;;
    --no-install-docker) INSTALL_DOCKER=no ;;
    --start) START=yes ;;
    --detect-only|--dry-run) DETECT_ONLY=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    *) [ -z "$ARG_URL" ] && ARG_URL=$1 ;;
  esac
  shift
done

# No terminal (pipe, CI, ssh -T): behave like --yes
[ -t 0 ] || YES=1

say() { printf '%s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
ask() { # ask VAR "question" default
  _v=$1; _q=$2; _d=$3
  if [ "$YES" = 1 ]; then eval "$_v=\$_d"; return; fi
  printf '%s [%s]: ' "$_q" "$_d"; read -r _a || _a=""
  eval "$_v=\${_a:-\$_d}"
}
confirm() { # confirm "question" default(y/n)
  [ "$YES" = 1 ] && { [ "$2" = y ]; return; }
  printf '%s [%s]: ' "$1" "$([ "$2" = y ] && echo Y/n || echo y/N)"; read -r _a || _a=""
  case "${_a:-$2}" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}
have() { command -v "$1" >/dev/null 2>&1; }
# Portable helpers (GNU and BSD/macOS): no sed -i, no stat -c
sed_inplace() { _f=$1; shift; _t="$_f.sedtmp.$$"; sed "$@" "$_f" > "$_t" && cat "$_t" > "$_f"; _r=$?; rm -f "$_t"; return $_r; }
fgid() { stat -Lc %g "$1" 2>/dev/null || stat -Lf %g "$1" 2>/dev/null || true; }
detect_tz() {
  _t=""
  [ -n "${TZ:-}" ] && [ -e "/usr/share/zoneinfo/$TZ" ] && _t=$TZ
  [ -z "$_t" ] && [ -r /etc/timezone ] && _t=$(head -1 /etc/timezone 2>/dev/null || true)
  [ -z "$_t" ] && have timedatectl && _t=$(timedatectl show -p Timezone --value 2>/dev/null || true)
  [ -z "$_t" ] && [ -L /etc/localtime ] && _t=$(readlink /etc/localtime | sed 's#.*/zoneinfo/##')
  case "$_t" in ""|*[!A-Za-z0-9_/+-]*) _t="" ;; esac
  echo "${_t:-Europe/Amsterdam}"
}

# ---------------------------------------------------------------- detection (no side effects)
detect() {
  ARCH=$(uname -m)
  case "$ARCH" in x86_64|amd64) ARCH_NAME=amd64 ;; aarch64|arm64) ARCH_NAME=arm64 ;; *) ARCH_NAME=$ARCH ;; esac
  OS_ID=""; OS_PRETTY=""; OS_LIKE=""
  if [ -r /etc/os-release ]; then
    OS_ID=$(. /etc/os-release; echo "${ID:-}"); OS_PRETTY=$(. /etc/os-release; echo "${PRETTY_NAME:-}"); OS_LIKE=$(. /etc/os-release; echo "${ID_LIKE:-}")
  fi
  PLATFORM=linux
  if [ "$(uname -s)" = Darwin ]; then
    PLATFORM=macos; OS_PRETTY="macOS $(sw_vers -productVersion 2>/dev/null || true)"
  elif [ -f /etc/synoinfo.conf ] || [ -f /etc.defaults/VERSION ]; then
    PLATFORM=synology
    OS_PRETTY="Synology DSM $(grep -E '^productversion=' /etc.defaults/VERSION 2>/dev/null | cut -d'"' -f2)"
  elif [ -f /etc/config/qpkg.conf ] || have getcfg; then PLATFORM=qnap; OS_PRETTY="QNAP QTS/QuTS"
  elif [ -f /etc/unraid-version ]; then PLATFORM=unraid; OS_PRETTY="Unraid $(sed -n 's/^version="\{0,1\}\([^"]*\).*/\1/p' /etc/unraid-version 2>/dev/null)"
  elif grep -qi truenas /etc/os-release /etc/version 2>/dev/null || have midclt; then PLATFORM=truenas; OS_PRETTY="TrueNAS SCALE ($OS_PRETTY)"
  elif grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then PLATFORM=wsl
  else
    case " $OS_ID $OS_LIKE " in
      *" ubuntu "*|*" debian "*) PLATFORM=debian ;;
      *" fedora "*|*" rhel "*|*" centos "*|*" rocky "*|*" almalinux "*) PLATFORM=rhel ;;
    esac
  fi
  VIRT=none
  if [ "$PLATFORM" = macos ]; then VIRT=none
  elif have systemd-detect-virt; then VIRT=$(systemd-detect-virt 2>/dev/null || true); [ -n "$VIRT" ] || VIRT=none
  elif [ -r /sys/class/dmi/id/product_name ]; then
    case "$(cat /sys/class/dmi/id/product_name 2>/dev/null)" in *VMware*) VIRT=vmware ;; *VirtualBox*) VIRT=oracle ;; *KVM*|*QEMU*) VIRT=kvm ;; esac
  fi
  case "$VIRT" in docker|podman) VIRT=container ;; esac
  [ "$VIRT" = none ] && [ -f /.dockerenv ] && VIRT=container
  [ "$VIRT" = none ] && [ -r /proc/1/environ ] && tr '\0' '\n' < /proc/1/environ 2>/dev/null | grep -qx 'container=lxc' && VIRT=lxc
  case "$VIRT" in lxc|lxc-libvirt) VIRT=lxc ;; esac

  UID_N=$(id -u); GID_N=$(id -g); USER_N=$(id -un)
  IS_ROOT=0; [ "$UID_N" = 0 ] && IS_ROOT=1
  HAS_SUDO=0; if [ $IS_ROOT = 1 ]; then HAS_SUDO=1; elif have sudo; then sudo -n true 2>/dev/null && HAS_SUDO=1 || HAS_SUDO=maybe; fi
  SUDO=""; [ $IS_ROOT = 0 ] && have sudo && SUDO=sudo
  IN_DOCKER_GROUP=0; id -nG | tr ' ' '\n' | grep -qx docker && IN_DOCKER_GROUP=1

  DOCKER_BIN=""
  QPKG_DOCKER=""
  [ "$PLATFORM" = qnap ] && QPKG_DOCKER="$(getcfg container-station Install_Path -f /etc/config/qpkg.conf 2>/dev/null || echo /share/CACHEDEV1_DATA/.qpkg/container-station)/bin/docker"
  for c in docker /usr/local/bin/docker /volume1/@appstore/ContainerManager/usr/bin/docker $QPKG_DOCKER \
           /Applications/Docker.app/Contents/Resources/bin/docker "$HOME/.docker/bin/docker" /opt/homebrew/bin/docker podman; do
    if have "$c" || [ -x "$c" ]; then DOCKER_BIN=$c; break; fi
  done
  DOCKER_CMD=""; DOCKER_ACCESS=none; COMPOSE=no; DOCKER_VERSION=""
  if [ -n "$DOCKER_BIN" ]; then
    if "$DOCKER_BIN" info >/dev/null 2>&1; then DOCKER_CMD=$DOCKER_BIN; DOCKER_ACCESS=direct
    elif [ -n "$SUDO" ] && $SUDO -n "$DOCKER_BIN" info >/dev/null 2>&1; then DOCKER_CMD="sudo $DOCKER_BIN"; DOCKER_ACCESS=sudo
    elif [ -S /var/run/docker.sock ] || [ -S "${XDG_RUNTIME_DIR:-/run/user/$UID_N}/docker.sock" ]; then DOCKER_ACCESS=denied
    else DOCKER_ACCESS=daemon-down; fi
    DOCKER_VERSION=$("$DOCKER_BIN" --version 2>/dev/null | head -1 || true)
    [ -n "$DOCKER_CMD" ] && $DOCKER_CMD compose version >/dev/null 2>&1 && COMPOSE=v2
    if [ "$COMPOSE" = no ] && [ -n "$DOCKER_CMD" ] && have docker-compose; then COMPOSE=v1-only; fi
    # Compose present but daemon not reachable: still report the plugin
    if [ "$COMPOSE" = no ] && [ -z "$DOCKER_CMD" ] && "$DOCKER_BIN" compose version >/dev/null 2>&1; then COMPOSE=v2; fi
  fi
  # Engine type and the socket the containers must mount (DOCKER_SOCK in .env, used by compose, selfupdate and doctor)
  ENGINE=docker
  case "$DOCKER_VERSION" in *odman*) ENGINE=podman ;; esac
  SOCK_PATH=""
  if [ "$PLATFORM" = macos ]; then SOCK_PATH=/var/run/docker.sock   # Docker Desktop exposes this path inside its VM
  else
    _ctx=""
    [ -n "$DOCKER_BIN" ] && _ctx=$("$DOCKER_BIN" context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null | sed -n 's#^unix://##p' | head -1 || true)
    case "${DOCKER_HOST:-}" in unix://*) _ctx=${DOCKER_HOST#unix://} ;; esac
    _rt=${XDG_RUNTIME_DIR:-/run/user/$UID_N}
    for _p in $_ctx /var/run/docker.sock "$_rt/docker.sock" /run/podman/podman.sock "$_rt/podman/podman.sock"; do
      [ -S "$_p" ] && { SOCK_PATH=$_p; break; }
    done
    [ -n "$SOCK_PATH" ] || SOCK_PATH=/var/run/docker.sock
  fi
  ROOTLESS=0
  case "$SOCK_PATH" in /run/user/*|"${XDG_RUNTIME_DIR:-/nonexistent}"/*) ROOTLESS=1 ;; esac
  [ "$ROOTLESS" = 0 ] && [ -n "$DOCKER_CMD" ] && $DOCKER_CMD info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q rootless && ROOTLESS=1
  SOCK=no; [ -S "$SOCK_PATH" ] && SOCK=yes
  SOCK_PERM=$(ls -lL "$SOCK_PATH" 2>/dev/null | awk '{print $1" "$3":"$4}' || true)
  SOCK_GID=""; [ "$PLATFORM" != macos ] && [ "$SOCK" = yes ] && SOCK_GID=$(fgid "$SOCK_PATH")
  # Security-Enhanced Linux (Fedora/RHEL/Rocky): bind mounts need a label, the docker socket needs label=disable
  SELINUX=off
  if have getenforce; then case "$(getenforce 2>/dev/null)" in Enforcing) SELINUX=enforcing ;; Permissive) SELINUX=permissive ;; esac; fi
  # Host firewall (only reported, never changed)
  FIREWALL=none
  if have ufw && { ${SUDO:+$SUDO -n }ufw status 2>/dev/null | grep -q 'Status: active'; }; then FIREWALL=ufw
  elif have firewall-cmd && { firewall-cmd --state 2>/dev/null | grep -q running; }; then FIREWALL=firewalld; fi

  case $PLATFORM in
    synology) DEF_DIR=/volume1/docker/claude-chat; HOST_LABEL=NAS ;;
    qnap) DEF_DIR=/share/Container/claude-chat; [ -d /share/Container ] || [ ! -d /share/CACHEDEV1_DATA/Container ] || DEF_DIR=/share/CACHEDEV1_DATA/Container/claude-chat; HOST_LABEL=NAS ;;
    unraid) DEF_DIR=/mnt/user/appdata/claude-chat; HOST_LABEL=NAS ;;
    truenas)
      _pool=""; for _d in /mnt/*/; do case "$_d" in /mnt/.ix-apps*|"/mnt/*/") ;; *) [ -z "$_pool" ] && _pool=${_d%/} ;; esac; done
      DEF_DIR=${_pool:-/mnt/tank}/claude-chat; HOST_LABEL=NAS ;;
    macos) DEF_DIR=$HOME/claude-chat; HOST_LABEL=Mac ;;
    *) DEF_DIR=/opt/claude-chat; HOST_LABEL=server ;;
  esac
  case "$VIRT" in
    none|container) ;;
    lxc) HOST_LABEL=LXC ;;
    *) case $PLATFORM in synology|qnap|unraid|truenas) ;; *) HOST_LABEL=VM ;; esac ;;
  esac

  IP=""; have hostname && IP=$(hostname -I 2>/dev/null | awk '{print $1}' || true)
  [ -z "$IP" ] && have ipconfig && IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)
  [ -z "$IP" ] && have ip && IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')
  MEM_MB=0
  if [ -r /proc/meminfo ]; then MEM_MB=$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)
  elif have sysctl; then MEM_MB=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1048576 )); fi
  DISK_PATH=$SRC_DIR; [ -d "$(dirname "$DEF_DIR")" ] && DISK_PATH=$(dirname "$DEF_DIR")
  DISK_GB=$(df -Pk "$DISK_PATH" 2>/dev/null | awk 'NR==2 {printf "%d", $4/1048576}' || echo 0)
}

port_free() {
  if have ss; then ! ss -ltnH "sport = :$1" 2>/dev/null | grep -q .
  elif have lsof && [ "$(uname -s)" = Darwin ]; then ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  elif have netstat; then ! netstat -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$"
  else ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; fi
}
next_free_port() { p=$1; n=0; while ! port_free "$p" && [ $n -lt 50 ]; do p=$((p+1)); n=$((n+1)); done; echo "$p"; }

detect
PORT_WANT=${ARG_PORT:-15980}
if [ -f "$SRC_DIR/.env" ] && [ -z "$ARG_PORT" ]; then PORT_WANT=$(grep -E '^APP_PORT=' "$SRC_DIR/.env" | cut -d= -f2 | head -1); PORT_WANT=${PORT_WANT:-15980}; fi
PORT_STATE=free; port_free "$PORT_WANT" || PORT_STATE=in-use
PORT_FREE=$(next_free_port "$PORT_WANT")

summary() {
  say "== Detected environment =="
  say "  Platform:       $PLATFORM ($OS_PRETTY)"
  say "  Architecture:   $ARCH ($ARCH_NAME)"
  case "$VIRT" in
    none) _vn="" ;;
    lxc) _vn=" (LXC container: Docker inside needs nesting and keyctl, see the warning below)" ;;
    container) _vn=" (inside a container: Docker-in-Docker, only for testing)" ;;
    *) _vn=" (virtual machine: use the VM IP below, with a bridged network if other devices must reach it)" ;;
  esac
  say "  Virtualization: $VIRT$_vn"
  say "  Network IP:     ${IP:-unknown}"
  say "  User:           $USER_N (uid $UID_N, gid $GID_N), root=$([ $IS_ROOT = 1 ] && echo yes || echo no), sudo=$(case $HAS_SUDO in 1) echo yes ;; maybe) echo "needs password" ;; *) echo no ;; esac), docker group=$([ $IN_DOCKER_GROUP = 1 ] && echo yes || echo no)"
  say "  Docker:         ${DOCKER_VERSION:-not installed}"
  say "  Docker access:  $DOCKER_ACCESS$( [ -n "$DOCKER_CMD" ] && echo " (using: $DOCKER_CMD)")  socket: $SOCK ${SOCK_PERM:+($SOCK_PERM)}"
  say "  Engine:         $ENGINE$( [ $ROOTLESS = 1 ] && echo ' (rootless)')  socket to mount: $SOCK_PATH${SOCK_GID:+ (gid $SOCK_GID)}"
  say "  SELinux:        $SELINUX    Firewall: $FIREWALL    Time zone: $(detect_tz)"
  say "  Compose v2:     $COMPOSE"
  say "  Port $PORT_WANT:    $PORT_STATE$( [ "$PORT_STATE" = in-use ] && echo " (next free: $PORT_FREE)")"
  say "  Resources:      ${MEM_MB} MB RAM, ${DISK_GB} GB free on $DISK_PATH"
  say "  Install dir:    suggested $DEF_DIR (this checkout: $SRC_DIR)"
  say "  Volumes:        named Docker volumes (owned inside Docker, no host UID/GID setup needed); bind mounts need read access for others on: database/migrations, nginx, shared-skills, import"
}
problems() {
  [ "$MEM_MB" -gt 0 ] && [ "$MEM_MB" -lt 3500 ] && warn "Only ${MEM_MB} MB RAM; about 4 GB is advised (the build is heavy). Add swap or RAM."
  [ "$DISK_GB" -gt 0 ] && [ "$DISK_GB" -lt 10 ] && warn "Only ${DISK_GB} GB free; the images and volumes need roughly 10 GB."
  [ "$PLATFORM" = wsl ] && warn "WSL: use Docker Desktop with WSL integration enabled (or Docker Engine with systemd) and keep the project inside the Linux filesystem (not /mnt/c)."
  [ "$PLATFORM" = synology ] && [ $IS_ROOT = 0 ] && warn "Synology: docker needs root. Run this with sudo or log in over SSH as an admin user with sudo."
  [ "$PLATFORM" = macos ] && warn "macOS: use Docker Desktop (file sharing must include the install directory, default /Users). Chromium and the build run in its Linux VM; give it at least 4 GB RAM."
  [ "$PLATFORM" = qnap ] && warn "QNAP: install 'Container Station' first (it provides docker and compose); use SSH as admin. Docker is at $(dirname "${DOCKER_BIN:-/share/CACHEDEV1_DATA/.qpkg/container-station/bin/docker}")."
  [ "$PLATFORM" = unraid ] && warn "Unraid: needs the Docker service enabled and the Compose plugin (Apps > 'Docker Compose Manager', or Unraid 7+). Keep the install on the array/cache (/mnt/user/appdata), not on the USB flash (/boot)."
  [ "$PLATFORM" = truenas ] && warn "TrueNAS SCALE: needs 24.10 or newer (Docker based). Keep the install in a dataset, not on the boot pool; the stack runs next to, not inside, the Apps UI."
  [ "$VIRT" = lxc ] && warn "Proxmox LXC: enable nesting and keyctl for this container on the Proxmox host: 'pct set <CTID> --features nesting=1,keyctl=1', then 'pct reboot <CTID>' (an unprivileged CT works with both; without them Docker fails with 'permission denied' or 'OCI runtime create failed'). Give it at least 4 GB RAM and 10 GB disk."
  [ "$VIRT" = container ] && warn "This looks like a container. Docker-in-Docker needs --privileged and its own /var/lib/docker volume; use it for testing only."
  [ "$ENGINE" = podman ] && warn "Podman: experimental. Needs 'podman compose' (or docker-compose) against the Podman socket: systemctl --user enable --now podman.socket"
  [ "$ROOTLESS" = 1 ] && warn "Rootless Docker/Podman: experimental. The socket is $SOCK_PATH (set as DOCKER_SOCK in .env); ports below 1024 and some host-level admin-chat features are not available."
  [ "$SELINUX" != off ] && say "  Note: SELinux is $SELINUX: setup adds :z labels to the bind mounts and label=disable for the docker socket (in .env)."
  case "$ARCH_NAME" in amd64|arm64) ;; *) warn "Architecture $ARCH is untested; the Go device agent and Chromium build may fail." ;; esac
  case "$DOCKER_ACCESS" in
    denied) warn "Docker is installed but this user cannot reach /var/run/docker.sock. Fix: sudo usermod -aG docker $USER_N, then log out and in again (or run with sudo)." ;;
    daemon-down) warn "Docker is installed but the daemon is not running. Try: sudo systemctl start docker" ;;
  esac
  [ "$COMPOSE" = v1-only ] && warn "Only the old docker-compose v1 was found; Docker Compose v2 (docker compose) is required."
  return 0
}

say "Claude Chat setup"; say
summary; say
problems
if [ $DETECT_ONLY = 1 ]; then say; say "Detect-only: nothing was changed."; exit 0; fi
say

# ---------------------------------------------------------------- Docker installation (Ubuntu/Debian only)
need_docker=0
[ -z "$DOCKER_BIN" ] && need_docker=1
[ -n "$DOCKER_BIN" ] && [ "$COMPOSE" = no ] && need_docker=1
[ "$COMPOSE" = v1-only ] && need_docker=1
if [ $need_docker = 1 ]; then
  if { [ "$PLATFORM" = debian ] || [ "$PLATFORM" = rhel ]; } && [ "$INSTALL_DOCKER" != no ]; then
    say "Docker or Docker Compose v2 is missing."
    say "I can install Docker Engine plus the Compose plugin with Docker's official script (https://get.docker.com):"
    say "it adds Docker's $( [ "$PLATFORM" = rhel ] && echo dnf || echo apt ) repository, installs docker-ce and the compose plugin, starts the service, and"
    say "adds '$USER_N' to the docker group (re-login needed for that; this run uses sudo meanwhile)."
    if [ "$INSTALL_DOCKER" = yes ] || confirm "Install Docker now?" y; then
      [ $IS_ROOT = 1 ] || have sudo || die "sudo is needed to install Docker. Install sudo or run this script as root."
      if ! have curl; then
        if [ "$PLATFORM" = rhel ]; then $SUDO dnf install -y -q curl ca-certificates || $SUDO yum install -y -q curl ca-certificates
        else $SUDO apt-get update -qq && $SUDO apt-get install -y -qq curl ca-certificates; fi
      fi
      tmp=$(mktemp "${TMPDIR:-/tmp}/ccsetup.XXXXXX"); curl -fsSL https://get.docker.com -o "$tmp"; $SUDO sh "$tmp"; rm -f "$tmp"
      [ $IS_ROOT = 1 ] || $SUDO usermod -aG docker "$USER_N" || true
      $SUDO systemctl enable --now docker 2>/dev/null || true
      detect
      [ -n "$DOCKER_CMD" ] || { DOCKER_BIN=docker; DOCKER_CMD="${SUDO:+$SUDO }docker"; }
    fi
  else
    case $PLATFORM in
      synology) say "Install 'Container Manager' from the Synology Package Center, then run this script again." ;;
      wsl) say "Install Docker Desktop for Windows and enable WSL integration for this distro, then run this script again." ;;
      macos) say "Install Docker Desktop (https://www.docker.com/products/docker-desktop/ or: brew install --cask docker), start it, then run this script again." ;;
      qnap) say "Install 'Container Station' from the QNAP App Center, then run this script again over SSH." ;;
      unraid) say "Enable Docker under Settings > Docker and install the Compose plugin, then run this script again." ;;
      truenas) say "Use TrueNAS SCALE 24.10 or newer (Docker based), then run this script again." ;;
      debian|rhel) say "Install Docker Engine and the Compose plugin (https://docs.docker.com/engine/install/), then run this script again." ;;
      *) say "Install Docker Engine and the Compose v2 plugin for your distribution (https://docs.docker.com/engine/install/), then run this script again." ;;
    esac
    [ "$DOCKER_BIN" = "" ] && warn "Docker not found; continuing with the configuration only."
  fi
fi
[ -n "$DOCKER_CMD" ] || DOCKER_CMD=${DOCKER_BIN:-docker}

# ---------------------------------------------------------------- install location
if [ -n "$ARG_DIR" ]; then WANT_DIR=$ARG_DIR
elif [ "$YES" = 1 ]; then WANT_DIR=$SRC_DIR          # non-interactive: stay where the checkout is (old behaviour)
else ask WANT_DIR "Install directory" "$DEF_DIR"; fi
case "$WANT_DIR" in /*) ;; *) WANT_DIR="$(pwd)/$WANT_DIR" ;; esac
WANT_DIR=${WANT_DIR%/}
if [ "$WANT_DIR" != "$SRC_DIR" ]; then
  if [ -e "$WANT_DIR" ] && [ -n "$(ls -A "$WANT_DIR" 2>/dev/null)" ]; then die "$WANT_DIR exists and is not empty."; fi
  parent=$(dirname "$WANT_DIR"); S=""
  if ! { mkdir -p "$parent" 2>/dev/null && [ -w "$parent" ]; }; then
    [ -n "$SUDO" ] || [ $IS_ROOT = 1 ] || die "Cannot write to $parent and sudo is not available."
    S=$SUDO
  fi
  $S mkdir -p "$WANT_DIR"
  $S cp -a "$SRC_DIR/." "$WANT_DIR/"
  [ -n "$S" ] && $S chown -R "$UID_N:$GID_N" "$WANT_DIR"
  say "Copied the project to $WANT_DIR (the original checkout in $SRC_DIR is left alone; you can delete it)."
  SRC_DIR=$WANT_DIR
fi
cd "$SRC_DIR"

# ---------------------------------------------------------------- port and URL
PORT=${ARG_PORT:-$PORT_WANT}
if ! port_free "$PORT" && ! [ -f .env ]; then
  warn "Port $PORT is already in use."
  ask PORT "Port for Claude Chat" "$(next_free_port "$PORT")"
fi
if [ -n "$ARG_URL" ]; then URL=$ARG_URL
elif [ -f .env ]; then URL=""
else
  if [ "$PLATFORM" = wsl ] || [ -z "$IP" ]; then DEF_URL="http://localhost:$PORT"; else DEF_URL="http://$IP:$PORT"; fi
  ask URL "URL users will open (APP_URL; use your https address if behind a reverse proxy)" "$DEF_URL"
fi

# ---------------------------------------------------------------- .env
rnd() { openssl rand -hex "$1"; }
esc() { printf '%s' "$1" | sed 's/[&#\\]/\\&/g'; }
have openssl || die "openssl is required (sudo apt install openssl)."
[ -f .env.example ] || die ".env.example not found in $SRC_DIR"
ENV_NEW=0
if [ ! -f .env ]; then
  ENV_NEW=1
  # A leftover Postgres volume from an earlier attempt keeps its old password and schema state
  if [ -n "$DOCKER_CMD" ] && $DOCKER_CMD volume ls -q 2>/dev/null | grep -qx 'claude-chat_postgres_data'; then
    warn "A Docker volume 'claude-chat_postgres_data' already exists from an earlier install; the new password would not match."
    warn "If this is a fresh start, remove it first: $DOCKER_CMD compose down -v   (this deletes that database)"
  fi
  WD_PORT=$(next_free_port "${WD_WANT:-15981}")
  [ "$WD_PORT" = "$PORT" ] && WD_PORT=$(next_free_port $((PORT+1)))
  [ "$WD_PORT" != 15981 ] && warn "Port 15981 (watchdog) is in use; using $WD_PORT (WATCHDOG_PORT in .env)."
  sed -e "s#^APP_URL=.*#APP_URL=$(esc "$URL")#" \
      -e "s#^WATCHDOG_PORT=.*#WATCHDOG_PORT=$WD_PORT#" \
      -e "s#^APP_PORT=.*#APP_PORT=$PORT#" \
      -e "s#^PROJECT_DIR=.*#PROJECT_DIR=$(esc "$SRC_DIR")#" \
      -e "s#^HOST_LABEL=.*#HOST_LABEL=$HOST_LABEL#" \
      -e "s#^POSTGRES_PASSWORD=.*#POSTGRES_PASSWORD=$(rnd 24)#" \
      -e "s#^REDIS_PASSWORD=.*#REDIS_PASSWORD=$(rnd 24)#" \
      -e "s#^JWT_SECRET=.*#JWT_SECRET=$(rnd 64)#" \
      -e "s#^ENCRYPTION_KEY=.*#ENCRYPTION_KEY=$(rnd 32)#" \
      -e "s#^INTERNAL_API_KEY=.*#INTERNAL_API_KEY=$(rnd 32)#" \
      .env.example > .env
  chmod 600 .env
  say "Created .env (APP_URL=$URL, APP_PORT=$PORT, PROJECT_DIR=$SRC_DIR)"
else
  say ".env exists: kept, only missing settings are added"
  cur=$(grep -E '^PROJECT_DIR=' .env | cut -d= -f2-)
  [ -n "$cur" ] && [ "$cur" != "$SRC_DIR" ] && warn "PROJECT_DIR in .env is $cur but this directory is $SRC_DIR. Update it, or the admin chat, selfupdate and backups look in the wrong place."
fi

# ---------------------------------------------------------------- generated extras and optional integrations
# Fills only keys that are missing or empty in .env (also on an existing install after an update); values that
# are already set are never changed. A backup of an existing .env is made before the first change.
envget() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }
ENV_BAK=""
bak() { if [ "$ENV_NEW" = 0 ] && [ -z "$ENV_BAK" ]; then ENV_BAK=".env.bak-$(date +%Y%m%d-%H%M%S)"; cp -p .env "$ENV_BAK"; chmod 600 "$ENV_BAK"; fi; }
envdel() { bak; sed_inplace .env "/^$1=/d"; }
envset() { # envset KEY VALUE: only when empty or missing
  [ -n "$2" ] || return 0
  [ -z "$(envget "$1")" ] || return 0
  bak
  if grep -qE "^$1=" .env; then sed_inplace .env "s#^$1=.*#$1=$(esc "$2")#"
  else printf '%s=%s\n' "$1" "$2" >> .env; fi
  ADDED="$ADDED $1"
}
ask_secret() { # ask_secret VAR "question": hidden input, empty = skip
  _v=$1; [ "$YES" = 1 ] && { eval "$_v=''"; return; }
  printf '%s: ' "$2"; stty -echo 2>/dev/null || true; read -r _a || _a=""; stty echo 2>/dev/null || true; printf '\n'
  eval "$_v=\$_a"
}
b64url_hex() { printf '%b' "$(printf '%s' "$1" | sed 's/../\\x&/g')" | base64 | tr '+/' '-_' | tr -d '=\n'; }
vapid_keys() { # prints "PUBLIC PRIVATE" (base64url, P-256), empty on failure
  _t=$(openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl ec -text -noout 2>/dev/null) || return 0
  _priv=$(printf '%s\n' "$_t" | sed -n '/^priv:/,/^pub:/p' | grep -vE '^(priv|pub):' | tr -d ' :\n')
  _pub=$(printf '%s\n' "$_t" | sed -n '/^pub:/,/^ASN1/p' | grep -vE '^(pub:|ASN1)' | tr -d ' :\n')
  _priv=$(printf '%s' "$_priv" | sed 's/^00\(.\{64\}\)$/\1/')
  [ ${#_priv} = 64 ] && [ ${#_pub} = 130 ] || return 0
  echo "$(b64url_hex "$_pub") $(b64url_hex "$_priv")"
}
ADDED=""; PIN_NEW=""
APPURL=$(envget APP_URL); APPURL=${APPURL%/}

# Platform settings (only keys that are missing; defaults of an existing install stay as they are)
[ "$ENV_NEW" = 1 ] && envset TZ "$(detect_tz)"
[ "$SOCK_PATH" != /var/run/docker.sock ] && envset DOCKER_SOCK "$SOCK_PATH"
if [ -n "$SOCK_GID" ] && [ "$SOCK_GID" != 0 ]; then
  # The admin chat runs as uid 1001 gid 0 and loses supplementary groups, so a socket like root:docker 660 is out of
  # reach: the backend relays it (DOCKER_SOCK_RELAY) as /var/run/docker.sock for gid 0. DOCKER_GID: group_add.
  envset DOCKER_GID "$SOCK_GID"; envset DOCKER_SOCK_TARGET /var/run/docker-host.sock; envset DOCKER_SOCK_RELAY /var/run/docker-host.sock
fi
if [ "$SELINUX" != off ]; then envset BIND_RO "ro,z"; envset BIND_RW "z"; fi

# Always generated (no questions)
envset WATCHDOG_KEY "$(rnd 32)"
envset FILES_KEY "$(rnd 32)"
if [ -z "$(envget WATCHDOG_PIN)" ]; then PIN_NEW=$(od -An -N4 -tu4 /dev/urandom | tr -d ' ' | awk '{printf "%06d", $1 % 1000000}'); envset WATCHDOG_PIN "$PIN_NEW"; fi
if [ -z "$(envget VAPID_PUBLIC_KEY)" ] || [ -z "$(envget VAPID_PRIVATE_KEY)" ]; then
  VK=$(vapid_keys)
  if [ -n "$VK" ]; then
    # Replace as a pair, so a half-filled pair never mixes keys
    envdel VAPID_PUBLIC_KEY; envdel VAPID_PRIVATE_KEY
    envset VAPID_PUBLIC_KEY "${VK% *}"; envset VAPID_PRIVATE_KEY "${VK#* }"
  else warn "Could not generate web push keys with openssl; push notifications stay off."; fi
fi

# Admin e-mail: web push contact and watchdog alerts
ADMIN_MAIL=$(envget WATCHDOG_MAIL_TO)
if [ -z "$ADMIN_MAIL" ]; then
  ask ADMIN_MAIL "Admin e-mail for push contact and watchdog alerts (Enter = skip)" ""
  if [ -n "$ADMIN_MAIL" ]; then
    envset WATCHDOG_MAIL_TO "$ADMIN_MAIL"
    case "$(envget VAPID_SUBJECT)" in ""|mailto:admin@example.com) envdel VAPID_SUBJECT; envset VAPID_SUBJECT "mailto:$ADMIN_MAIL" ;; esac
  fi
fi

# Gmail "Sign in with Google"
if [ -z "$(envget GMAIL_OAUTH_CLIENT_ID)" ] && [ "$YES" != 1 ]; then
  say
  if confirm "Set up 'Sign in with Google' for Gmail mailboxes (needs a Google Cloud OAuth client)?" n; then
    say "  Google Cloud console > APIs & Services > Credentials > OAuth client ID > Web application"
    say "  Authorized redirect URI: ${APPURL:-<APP_URL>}/api/gmail/oauth/callback   (enable the Gmail API too)"
    ask G_ID "  Client ID (Enter = skip)" ""
    if [ -n "$G_ID" ]; then
      ask_secret G_SECRET "  Client secret"
      if [ -n "$G_SECRET" ]; then envset GMAIL_OAUTH_CLIENT_ID "$G_ID"; envset GMAIL_OAUTH_CLIENT_SECRET "$G_SECRET"
      else warn "No client secret given; Sign in with Google stays off."; fi
    fi
  fi
fi

# Watchdog alert mail via Microsoft 365 (Graph)
if [ -z "$(envget ALERT_CLIENT_ID)" ] && [ "$YES" != 1 ]; then
  say
  if confirm "Send watchdog alert mail via Microsoft 365 (needs an Entra app with Mail.Send)?" n; then
    say "  Entra admin center > App registrations > New; API permissions: Microsoft Graph > Application > Mail.Send (grant admin consent)"
    ask A_TEN "  Tenant ID" ""
    ask A_ID "  Application (client) ID (not the Object ID)" ""
    ask_secret A_SEC "  Client secret (value, not the secret ID)"
    ask A_FROM "  Send from (existing mailbox in that tenant)" "$ADMIN_MAIL"
    ask A_TO "  Send alerts to" "${ADMIN_MAIL:-$A_FROM}"
    if [ -n "$A_TEN" ] && [ -n "$A_ID" ] && [ -n "$A_SEC" ] && [ -n "$A_FROM" ] && [ -n "$A_TO" ]; then
      envset ALERT_TENANT_ID "$A_TEN"; envset ALERT_CLIENT_ID "$A_ID"; envset ALERT_CLIENT_SECRET "$A_SEC"
      envset ALERT_FROM "$A_FROM"; envset ALERT_TO "$A_TO"; envset WATCHDOG_MAIL_TO "$A_TO"
      envdel WATCHDOG_MAIL_TRANSPORT; envset WATCHDOG_MAIL_TRANSPORT graph
    else warn "Not all fields filled in; watchdog alert mail stays off."; fi
  fi
fi
[ "$ENV_NEW" = 1 ] && chmod 600 .env   # an existing .env keeps its mode (on a NAS it is group-readable for the admin chat)
[ -n "$ADDED" ] && say "Set in .env:$ADDED${ENV_BAK:+ (backup: $ENV_BAK)}"
[ -n "$PIN_NEW" ] && say "Watchdog PIN (for restart/rollback on the recovery page): $PIN_NEW   (also in .env as WATCHDOG_PIN)"

# ---------------------------------------------------------------- files and permissions
mkdir -p signing import shared-skills
if [ ! -s signing/codesign.key ]; then
  # macOS ships LibreSSL, whose older versions lack -addext: fall back to a certificate without the extension
  openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
    -keyout signing/codesign.key -out signing/codesign.crt \
    -subj "/CN=Claude Chat Agent" -addext "extendedKeyUsage=codeSigning" >/dev/null 2>&1 \
  || openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
    -keyout signing/codesign.key -out signing/codesign.crt -subj "/CN=Claude Chat Agent" >/dev/null 2>&1 \
  || die "Could not create the code signing certificate with openssl."
  chmod 600 signing/codesign.key
  say "Created self-signed code signing certificate in signing/"
fi
# Postgres (uid 70 inside its image), nginx and the backend read these bind mounts as other users. A restrictive
# umask at clone time (077) or a root-owned 700 checkout made Postgres skip database/migrations with
# 'permission denied', leaving an empty database ('relation ... does not exist'). Make them world-readable.
for d in database/migrations nginx shared-skills import; do
  [ -e "$d" ] && chmod -R a+rX "$d" 2>/dev/null || true
done
if [ -n "$(find database/migrations -name '*.sql' ! -perm -o=r 2>/dev/null)" ]; then
  warn "Some files in database/migrations are not world-readable; Postgres will fail to create the tables. Run: chmod -R a+rX database/migrations"
fi
ls database/migrations/*.sql >/dev/null 2>&1 || warn "database/migrations has no .sql files; the database would stay empty. Re-clone the repository."

# Shield the project from normal chats (they run as uid 1001 gid 1001) while the admin chat (uid 1001, gid 0) keeps
# access: group root, group-writable, setgid so new files keep gid 0, no access for others except 'traverse' (the
# Postgres and nginx containers read database/migrations and nginx as other users). Not on Synology (the image
# closes /volume1 itself) and not on macOS (Docker Desktop shares files through a VM with its own permissions).
lock_project_dir() {
  case "$PLATFORM" in synology|macos) return 0 ;; esac
  case "$SRC_DIR" in /volume[0-9]*) return 0 ;; esac
  [ "$SOCK" = yes ] || return 0
  _S=""; [ $IS_ROOT = 1 ] || _S=$SUDO
  if [ $IS_ROOT = 0 ] && [ -z "$_S" ]; then warn "Cannot make $SRC_DIR group root (no sudo): normal chats may be able to read the source and .env. Run: sudo chgrp -R 0 $SRC_DIR && sudo chmod -R g+rwX,o-rwx $SRC_DIR"; return 0; fi
  if $_S chgrp -R 0 "$SRC_DIR" 2>/dev/null && $_S chmod -R g+rwX,o-rwx "$SRC_DIR" 2>/dev/null; then
    $_S find "$SRC_DIR" -type d -exec chmod g+s {} + 2>/dev/null || true
    $_S chmod o+x "$SRC_DIR"
    for d in database database/migrations nginx; do [ -e "$d" ] && $_S chmod a+rX "$d" && $_S chmod -R a+rX "$d" 2>/dev/null || true; done
    say "Project dir $SRC_DIR is now group root (gid 0), mode 2770: only the admin chat and root can read the source and .env."
  else
    warn "Could not set group root on $SRC_DIR (file system without chown/ACL?). Normal chats might read the source and .env; the backend logs a warning at startup."
  fi
}
lock_project_dir

# ---------------------------------------------------------------- start
CC="$DOCKER_CMD compose"
say
if [ "$START" = ask ]; then confirm "Build and start Claude Chat now (docker compose up -d --build)?" n && START=yes || START=no; fi
if [ "$START" = yes ]; then
  [ "$COMPOSE" != no ] || [ -n "$DOCKER_BIN" ] || die "Docker is not available; cannot start."
  $CC up -d --build || {
    [ "$VIRT" = lxc ] && warn "Docker failed inside this LXC container. Enable nesting and keyctl on the Proxmox host: pct set <CTID> --features nesting=1,keyctl=1 && pct reboot <CTID>"
    [ "$SELINUX" != off ] && warn "SELinux is $SELINUX: check 'sudo ausearch -m avc -ts recent' if a container cannot start or read its mounts."
    die "docker compose up failed (see the output above); fix the cause and run: $CC up -d --build"
  }
  say "Started. Admin password: $CC logs backend | grep WACHTWOORD"
else
  say "Next:"
  say "  cd $SRC_DIR && $CC up -d --build"
  say "  $CC logs backend | grep WACHTWOORD    # admin password, unless ADMIN_PASSWORD is set"
fi
[ $IN_DOCKER_GROUP = 0 ] && [ $IS_ROOT = 0 ] && [ "$DOCKER_ACCESS" != direct ] && say "Note: until you log out and in again, use sudo for docker commands."
# ---------------------------------------------------------------- network notes
APPURL=$(envget APP_URL); APPURL=${APPURL%/}
case "$APPURL" in
  https://*|http://localhost*|http://127.0.0.1*) ;;
  *) say; warn "APP_URL is $APPURL (http). Browsers only allow web push notifications and installing the app (PWA) on https or localhost. Put a reverse proxy with a certificate in front (Caddy, nginx, Traefik, Cloudflare Tunnel) and set APP_URL to the https address." ;;
esac
_wdp=$(envget WATCHDOG_PORT); _wdp=${_wdp:-15981}
case "$FIREWALL" in
  ufw) say "Firewall: ufw is active. Allow the web port if other devices must connect: sudo ufw allow $(envget APP_PORT)/tcp   (the watchdog on $_wdp listens on 127.0.0.1 only; published Docker ports bypass ufw rules, so check with: sudo ufw status, ss -ltn)" ;;
  firewalld) say "Firewall: firewalld is active. Allow the web port if other devices must connect: sudo firewall-cmd --permanent --add-port=$(envget APP_PORT)/tcp && sudo firewall-cmd --reload" ;;
esac
# ---------------------------------------------------------------- still to configure
TODO=""
[ -z "$(envget VAPID_PRIVATE_KEY)" ] && TODO="$TODO\n  - Web push: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are empty, so push notifications are off"
[ -z "$(envget WATCHDOG_MAIL_TO)" ] && TODO="$TODO\n  - Admin e-mail: WATCHDOG_MAIL_TO is empty (push contact stays admin@example.com, no alert address)"
[ -z "$(envget GMAIL_OAUTH_CLIENT_ID)" ] && TODO="$TODO\n  - Gmail 'Sign in with Google' is off (GMAIL_OAUTH_CLIENT_ID/SECRET); Gmail with an app password still works"
[ -z "$(envget ALERT_CLIENT_ID)" ] && [ "$(envget WATCHDOG_MAIL_TRANSPORT)" != gmail ] && TODO="$TODO\n  - Watchdog alert mail is off (ALERT_* for Microsoft 365); the watchdog still checks and restarts"
if [ -n "$TODO" ]; then
  say; say "Still to configure (optional; run ./setup.sh again or edit .env, then docker compose up -d):"
  printf '%b\n' "${TODO#\\n}"
fi
say "Open: $(grep -E '^APP_URL=' .env | cut -d= -f2-)"
