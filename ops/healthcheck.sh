#!/bin/sh
# Dagelijkse gezondheidscheck (alleen lezen, behalve check 7: bronbestanden groepsschrijfbaar maken). Uitvoer: per check een regel "OK ..." of "LET OP ...";
# laatste regel "SAMENVATTING: n afwijking(en)". Domeinen voor de certificaatcheck: healthcheck-domains.txt.
P=${P:-/volume1/docker/claude-chat}
D=$(dirname "$0")
N=0
ok()   { echo "OK      $*"; }
warn() { echo "LET OP  $*"; N=$((N+1)); }

# 1. backup van claude-chat: nieuwste map jonger dan 26 uur, dump en manifest aanwezig
B=$(ls -1d "$P"/backups/20??-??-??_??-?? 2>/dev/null | sort | tail -1)
if [ -z "$B" ]; then warn "backup: geen backupmap gevonden in $P/backups"
else
  age=$(( ( $(date +%s) - $(stat -c %Y "$B/manifest.json" 2>/dev/null || echo 0) ) / 3600 ))
  dump=$(stat -c %s "$B/dump.sql" 2>/dev/null || echo 0)
  if [ ! -f "$B/manifest.json" ]; then warn "backup: $(basename "$B") heeft geen manifest.json (onvolledig)"
  elif [ "$age" -gt 26 ]; then warn "backup: nieuwste backup is $age uur oud ($(basename "$B"))"
  elif [ "$dump" -lt 1000000 ]; then warn "backup: dump.sql in $(basename "$B") is maar $dump bytes"
  else ok "backup: $(basename "$B"), $age uur oud, dump $((dump/1048576)) MB"; fi
fi

# 2. doctor (diagnose van claude-chat)
out=$(timeout 120 doctor 2>&1); bad=$(printf '%s\n' "$out" | grep -E '^\[(FOUT|WARN|LET|ERR|FAIL)' | head -5)
if [ -n "$bad" ]; then printf '%s\n' "$bad" | while IFS= read -r l; do echo "LET OP  doctor: $l"; done; N=$((N+$(printf '%s\n' "$bad" | wc -l)))
else ok "doctor: alles groen"; fi

# 3. schijfruimte (volume met de projectmap en backups)
pct=$(df -P "$P" | awk 'NR==2{gsub("%","",$5); print $5}')
if [ -z "$pct" ]; then warn "schijf: check mislukt (df gaf niets)"; elif [ "$pct" -ge 85 ]; then warn "schijf: $pct% vol ($(df -h "$P" | awk 'NR==2{print $4}') vrij)"; else ok "schijf: $pct% vol"; fi

# 4. containers: herstarten, unhealthy, of gestopt terwijl ze altijd moeten draaien (preview telt niet mee)
cbad=""
for l in $(docker ps -a --format '{{.Names}}|{{.Status}}' | tr ' ' '_'); do
  name=${l%%|*}; st=${l#*|}
  case "$name" in claude-chat-preview-*|claude-chat-selfupdate|claude-chat-buildprune|claude-chat-doctor*) continue ;; esac
  case "$st" in
    Restarting*|*unhealthy*) cbad="$cbad $name($st)" ;;
    Exited*) pol=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$name" 2>/dev/null)
             case "$pol" in always|unless-stopped) cbad="$cbad $name($st)" ;; esac ;;
  esac
done
[ -n "$cbad" ] && warn "containers:$(echo "$cbad" | tr '_' ' ')" || ok "containers: $(docker ps -q | wc -l) draaien, geen afwijkingen"

# 5. certificaten: verlopen binnen 21 dagen of niet bereikbaar
cbad=""
for d in $(grep -vE '^\s*(#|$)' "$D/healthcheck-domains.txt" 2>/dev/null); do
  end=$(echo | timeout 10 openssl s_client -servername "$d" -connect "$d:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  if [ -z "$end" ]; then cbad="$cbad; $d niet bereikbaar"; continue; fi
  days=$(( ( $(date -d "$end" +%s) - $(date +%s) ) / 86400 ))
  [ "$days" -lt 21 ] && cbad="$cbad; $d verloopt over $days dagen"
done
[ -n "$cbad" ] && warn "certificaten:${cbad#;}" || ok "certificaten: $(grep -cvE '^\s*(#|$)' "$D/healthcheck-domains.txt") domeinen langer dan 21 dagen geldig"

# 6. nieuwe app-fouten (status new/open) in de laatste 24 uur
cnt=$(docker exec claude-chat-postgres-1 psql -U claudechat -d claudechat -Atc "SELECT count(*) FROM app_errors WHERE status NOT IN ('fixed','known','ignored') AND last_seen > now()-interval '24 hours'" 2>/dev/null)
if [ -z "$cnt" ]; then warn "app-fouten: check mislukt (database niet bereikbaar?)"; elif [ "$cnt" -gt 0 ]; then warn "app-fouten: $cnt nieuwe in de laatste 24 uur (Instellingen > Beheer)"; else ok "app-fouten: geen nieuwe in de laatste 24 uur"; fi

# 7. schrijfrechten bronbestanden: van de NAS gekopieerde bestanden zijn 644 en voor clauderunner niet schrijfbaar; herstelt zelf
n=$(P="$P" sh "$P/ops/fixperms.sh" --check 2>/dev/null)
if [ -z "$n" ]; then warn "schrijfrechten: check mislukt"
elif [ "$n" -gt 0 ]; then P="$P" sh "$P/ops/fixperms.sh" >/dev/null 2>&1; m=$(P="$P" sh "$P/ops/fixperms.sh" --check 2>/dev/null)
  [ "$m" = 0 ] && ok "schrijfrechten: $n bronbestand(en) groepsschrijfbaar gemaakt" || warn "schrijfrechten: $m bestand(en) nog niet schrijfbaar"
else ok "schrijfrechten: alle bronbestanden schrijfbaar"; fi

echo "SAMENVATTING: $N afwijking(en)"
