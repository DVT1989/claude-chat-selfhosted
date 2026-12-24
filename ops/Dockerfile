# Watchdog: independent of backend and nginx. Fixed actions only; talks to the host Docker daemon via the socket.
FROM node:24-alpine
RUN apk add --no-cache docker-cli docker-cli-compose
WORKDIR /app
RUN npm install --no-save --no-audit --no-fund bcryptjs@3 && npm cache clean --force
COPY doctor.js watchdog.js monitor.js core.js actions.js peers.js web.js sso.js totp.js exec.js ui.html gmail.js names.js mail-template.js logo.png ./
ENV WATCHDOG_DATA=/data NODE_ENV=production DOCKER_API_VERSION=1.43 WATCHDOG_SELF=1 PORT=8080
CMD ["node", "/app/watchdog.js"]
