# claude-chat: herstelgids (voor mensen, scripts en andere Claude-instanties)

Doel: als de app stuk is, kun je hier zien wat de bedoeling is, controleren waar het misgaat en herstellen. Alles hier werkt ook als de backend of Claude Code niet draait.

## Architectuur (docker compose, project "claude-chat", map = PROJECT_DIR, standaard /volume1/docker/claude-chat)
- nginx (stock image, poort APP_PORT, standaard 15980): /api/ gaat naar backend:4000 (prefix weg), de rest naar frontend:3000. Eigen /health.
- frontend (build ./frontend, Next.js, :3000, health /api/health), backend (build ./backend, Express :4000, health /health; bevat Claude Code CLI, docker CLI en de admin-chat; migraties draaien bij start).
- postgres:16 (database/gebruiker claudechat; schema volgt uit migraties plus code bij start), redis:7 (wachtwoord REDIS_PASSWORD).
- watchdog (build ./ops, poort WATCHDOG_PORT, standaard 15981): losse herstel-API, onafhankelijk van backend en nginx.
- Ketenvolgorde: nginx -> frontend/backend -> postgres + redis. Opstartvolgorde via depends_on: postgres/redis, backend, frontend, nginx.
- Volumes: postgres_data, redis_data, workspace_data, home_data (/claude-homes met OAuth-tokens), browser_data, transfers_data, whatsapp_data. Back-ups: backups/ (03:00, pg_dump + volume-tar).
- Uitrollen: selfupdate [-m titel] <backend|frontend|nginx|watchdog> bouwt in een hulpcontainer en zet een geslaagde build klaar in de uitrol-wachtrij ("klaargezet voor uitrol"); er herstart niets. Een admin voert de wachtrij in één keer door (uitrolknop in de admin-chat of Instellingen > Beheer > Wijzigingen; alles-of-niets). Direct herstarten kan met selfupdate --now [--force] <service>. Alleen watchdog gaat altijd direct. Klaargezette builds staan al als image; last-good verandert pas na het doorvoeren (groene healthchecks). Nooit zelf docker compose up/restart op de backend vanuit de admin-chat.

## Verwachte toestand
Alle services running en healthy, ketencontroles ok, schijf < 85%, Claude Code CLI start, minstens een Claude-account met bruikbaar OAuth-token. De exacte laatste goede toestand staat in last-good.json (git-commit, image-id en digest per service, gezondheidsadressen, namen van .env-sleutels zonder waarden, schema-samenvatting). Het wordt na elke geslaagde selfupdate geschreven, pas als alle healthchecks groen zijn. Zelfgebouwde images (backend, frontend, watchdog) krijgen de tag :last-good; de vorige last-good wordt :prev; een teruggedraaide mislukte versie wordt :failed.

## Gereedschap
Host of admin-chat: `sh <PROJECT_DIR>/backend/doctor.sh [opties]` (in de backend-image ook `doctor`). Draait in een hulpcontainer uit het :last-good-image.
- doctor [--json]: diagnose (containers, health, keten, schijf, back-up, Claude CLI, OAuth, .selfupdate.log, verschil met last-good).
- doctor --fix: herstart eerst elke stuk service, daarna rollback naar last-good voor zelfgebouwde services. Database terugzetten gebeurt nooit automatisch.
- doctor --rollback [backend|frontend]  of  selfupdate --rollback: last-good images terugzetten.
- doctor --log: uitvoer van de laatste --fix of --rollback (staat in .doctor.log). Exit: 0 ok, 1 waarschuwing, 2 fout.
NAS: docker staat op /usr/local/bin/docker en vraagt sudo; projectmap /volume1/docker/claude-chat. Draai `sudo sh backend/doctor.sh` op de host, of gebruik de watchdog-API.

## Watchdog-API (http://<host>:WATCHDOG_PORT, header x-watchdog-key: <WATCHDOG_KEY uit .env>)
Zonder sleutel alleen GET /health. Geen vrije shell, alleen vaste acties:
- GET /diagnose (json) of /diagnose?format=text; GET /logs?service=<nginx|frontend|backend|postgres|redis|watchdog>&tail=<1-1000> (geheimen verborgen); GET /last-good; GET /recovery (dit bestand); GET /selfupdate-log.
- POST /restart {"service":"backend"}; POST /rollback {"services":["backend"]} (leeg = alle zelfgebouwde); POST /doctor-fix. Ze geven 202 met een job-id; volg met GET /jobs/<id>. Eén actie tegelijk (409 anders).
De watchdog kan zichzelf niet herstarten; herstart hem met `selfupdate watchdog` of op de host `docker compose up -d --no-deps watchdog`.

## Bewaking, mail en herstelpagina (watchdog)
- Bewaking: de watchdog draait elke MONITOR_INTERVAL_SEC (standaard 300) de diagnose. Rood = uitkomst FAIL (WARN telt niet). Na MONITOR_REDS_BEFORE_RESTART (3) keer achter elkaar rood: eenmalig herstarten van de stuk services (doctor --restart-failed, geen rollback). Blijft het daarna rood: mail. Daarna maximaal een herinnering per MONITOR_REMIND_SEC (4 uur) en een herstelmail zodra het groen is. Wordt het groen voor de eerste mail, dan komt er geen mail. Status staat in het volume watchdog_data (/data/monitor.json), dus een herstart van de watchdog mailt niet opnieuw.
- Mail: transport via WATCHDOG_MAIL_TRANSPORT=gmail (standaard) of graph. Gmail (NAS): Gmail API (POST gmail/v1/users/me/messages/send, scope alleen gmail.send), access token via oauth2.googleapis.com/token met het refresh-token. .env: GOOGLE_MAIL_CLIENT_ID, GOOGLE_MAIL_CLIENT_SECRET, WATCHDOG_MAIL_TO (ontvanger), RECOVERY_BASE_URL (optioneel). Redirect-URI in de Google OAuth-client: https://claude.example.com/api/admin/google-mail/callback. Koppelen: Instellingen > Beheer (alleen admin), knop Koppelen; het refresh-token staat versleuteld in app_settings (backend) en in /data/gmail-token.enc (watchdog, zelfde ENCRYPTION_KEY), nooit in logs of .env (GOOGLE_REFRESH_TOKEN in .env is alleen een fallback). Testmail: knop Testmail versturen onder Beheer, of POST /test-mail op de watchdog (x-watchdog-key). Zonder token of client: geen mail, alleen log 'geen mail, alleen loggen'. invalid_grant (ingetrokken of verlopen): watchdog logt het, de app toont admins een melding; opnieuw koppelen onder Beheer. Graph (alternatief): ALERT_TENANT_ID, ALERT_CLIENT_ID, ALERT_CLIENT_SECRET, ALERT_FROM, ALERT_TO (app-recht Mail.Send, bij voorkeur beperkt met een Exchange application access policy). Ontbreekt er een waarde: geen mail en een WARN 'meldingen' in de diagnose. ALERT_ENABLED=0 zet mail en die waarschuwing uit. ALERT_DRY_RUN=1 schrijft de mail naar /data/outbox (graph, test). Na wijzigen van .env: selfupdate watchdog (compose leest .env pas dan).
- Herstelpagina: GET /herstel?t=<token> (via nginx: <APP_URL>/herstel). De mail bevat een willekeurige token (24 uur geldig, alleen de hash staat in monitor.json). Pagina en data (/herstel/api/status, /herstel/api/job, /herstel/api/actie) vragen die token, niet de WATCHDOG_KEY. Zonder geldige token (ontbrekend, fout of verlopen) geeft elk pad onder /herstel 404 met een neutrale nginx-achtige body, ook als de watchdog onbereikbaar is: geen hint dat de pagina bestaat. De knoppen Herstarten (alleen stuk services) en Terug naar laatst goede staat (rollback, versie en datum uit last-good.json) vragen ook WATCHDOG_PIN. Zonder pin in .env zijn de knoppen uit. Na 5 foute pincodes (globaal, dus ook achter een proxy) 15 minuten blokkade. Geen database-herstel op de pagina. De pagina is zelfstandig (eigen HTML, CSS en JS, licht en donker, 390 px tot desktop); WATCHDOG_THEME=blue of neutral.
- Binding: de watchdog luistert in zijn container op 8080 en is voor nginx bereikbaar als watchdog:8080 via het docker-netwerk claude-chat. Naar buiten staat poort WATCHDOG_PORT (15981) alleen op WATCHDOG_BIND (standaard 127.0.0.1), niet op 0.0.0.0. Voor LAN-toegang: WATCHDOG_BIND=<LAN-IP> in .env en selfupdate watchdog.
- nginx (nginx/default.conf): location ~ ^/herstel(/|$) proxyt naar http://watchdog:8080 met resolver 127.0.0.11 en het adres in een variabele, zodat nginx ook start en blijft werken zonder watchdog en niets van backend of frontend nodig heeft. Headers Host, X-Real-IP, X-Forwarded-For en X-Forwarded-Proto worden doorgegeven, Cache-Control no-store, proxy_buffering off. 502/503/504 geeft ook 404. De pincode-blokkade is globaal; de token-limiet gebruikt X-Real-IP van een privenetwerk-peer.
- Valt nginx zelf uit: de bewaking herstart nginx net als elke andere stuk service (na 3x rood). Herstelt nginx niet, dan is de directe poort de terugvaloptie: http://<LAN-IP van de host>:15981/herstel?t=<token> (vereist WATCHDOG_BIND=<LAN-IP>), of de API met x-watchdog-key (POST /restart {"service":"nginx"}, /doctor-fix).

## Herstelstappen (in deze volgorde, stop zodra het weer werkt)
1. Diagnose: GET /diagnose of `doctor`. Lees eerst de FAIL-regels; WARN is meestal geen storing.
2. Logs van de stuk service: GET /logs?service=...&tail=200 (of docker logs).
3. Eén service herstarten: POST /restart (of doctor --restart <svc>). Postgres en redis eerst, dan backend, frontend, nginx.
4. Nog stuk na een nieuwe uitrol: POST /rollback of selfupdate --rollback. Dit zet alleen images terug (code), niet de database. Migraties zijn alleen voorwaarts: een rollback over een schemawijziging heen is meestal veilig (nieuwe kolommen/tabellen worden genegeerd), maar controleer dat doctor "tabellen weg sinds last-good" niet meldt.
5. Database stuk of data verloren: NOOIT automatisch. Kies een back-up in backups/<datum>, zie de skill claude-chat-backups (pg_restore uit de dump, volumes uit de tar) en laat de gebruiker bevestigen.
6. Claude Code werkt niet, OAuth verlopen zonder refresh-token: opnieuw inloggen via Instellingen > Claude-accounts; de app zelf blijft dan wel draaien.
7. Schijf vol (> 95%): oude back-ups, docker image prune (nooit images met :last-good of :prev verwijderen), logs.
8. Alles verloren: git-commit uit last-good.json uitchecken en `docker compose build` + `docker compose up -d`; .env bevat de sleutelnamen die last-good noemt (waarden staan nergens anders).

## Grenzen
Geen herstel van de database zonder bevestiging. Geen sleutels of wachtwoorden in antwoorden. De watchdog heeft de docker-socket en leest de projectmap alleen-lezen: bescherm WATCHDOG_KEY als een root-sleutel.
