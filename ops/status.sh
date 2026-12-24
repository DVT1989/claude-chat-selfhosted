#!/bin/sh
# selfupdate --status: wat bouwt er, wat staat klaar voor uitrol en wat is laatst uitgerold.
Q() { docker exec claude-chat-postgres-1 psql -U claudechat -d claudechat -Atc "$1" 2>/dev/null; }
TZF="to_char(%s AT TIME ZONE 'Europe/Amsterdam','DD-MM HH24:MI')"
if docker ps --format '{{.Names}}' | grep -qx claude-chat-selfupdate; then
  echo "BOUWT NU: $(tail -1 "${P:-/volume1/docker/claude-chat}/.selfupdate.log" 2>/dev/null | cut -c1-120)"
else
  echo "BOUWT NU: niets"
fi
open=$(Q "SELECT '#'||id||'  '||array_to_string(services,',')||'  '||$(printf "$TZF" created_at)||'  '||left(title,70) FROM deploy_queue WHERE applied_at IS NULL ORDER BY id")
echo "KLAAR VOOR UITROL: $( [ -n "$open" ] && echo "$(echo "$open" | wc -l) item(s)" || echo "geen")"
[ -n "$open" ] && echo "$open" | sed 's/^/  /'
echo "LAATST UITGEROLD:"
Q "SELECT '#'||q.id||'  '||array_to_string(q.services,',')||'  '||$(printf "$TZF" q.applied_at)||'  '||coalesce(r.seconds::text||'s','?')||CASE WHEN r.ok IS FALSE THEN '  MISLUKT' ELSE '' END||'  '||left(q.title,60) FROM deploy_queue q LEFT JOIN deploy_runs r ON r.id=q.run_id WHERE q.applied_at IS NOT NULL ORDER BY q.applied_at DESC LIMIT 3" | sed 's/^/  /'
for s in backend frontend; do echo "LIVE $s: $(docker ps --filter name=claude-chat-$s-1 --format '{{.Status}}')"; done
docker ps --format '{{.Names}}' | grep -qx claude-chat-preview-nginx && echo "PREVIEW: draait op poort 15982" || echo "PREVIEW: uit"
