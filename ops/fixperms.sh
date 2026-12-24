#!/bin/sh
# Maakt bronbestanden groepsschrijfbaar (groep 0, waar clauderunner in zit), ook als ze van de NAS-gebruiker zijn.
# Alleen bronmappen en losse bestanden in de hoofdmap; nooit .env, backups, signing, sleutels, data of node_modules.
# Gebruik: selfupdate --fixperms [--check]   (--check telt alleen)
P=${P:-/volume1/docker/claude-chat}
SCRIPT='cd /p || exit 1
D=""; for d in backend frontend ops nginx database shared-skills browser-extension docs tools public-overlay; do [ -d "$d" ] && D="$D $d"; done
{ find $D \( -name node_modules -o -name .next -o -name dist -o -name signing \) -prune -o \( -name "*.key" -o -name "*.pem" -o -name "*.pfx" -o -name ".env*" \) -prune -o ! -perm -020 -print
  find . -maxdepth 0 ! -perm -020 -print
  find . -maxdepth 1 -type f ! -name ".env*" ! -name "*.tgz" ! -name "*.key" ! -name "*.pem" ! -perm -020 -print; } 2>/dev/null > /tmp/l
if [ "$MODE" = check ]; then wc -l < /tmp/l; else while IFS= read -r f; do chmod g+w "$f"; done < /tmp/l; echo "$(wc -l < /tmp/l) bestand(en) groepsschrijfbaar gemaakt"; fi'
MODE=fix; [ "$1" = "--check" ] && MODE=check
docker run --rm -u 0 -e MODE=$MODE --entrypoint sh -v "$P":/p nginx:stable-alpine -c "$SCRIPT"
