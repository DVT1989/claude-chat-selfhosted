# Bestandsdienst: hervatbare upload in stukken, video-verwerking (ffmpeg), poster en frames.
# Geen npm-afhankelijkheden: alleen Node en ffmpeg.
FROM node:24-alpine
RUN apk add --no-cache ffmpeg tini
WORKDIR /app
COPY server.js process.js ./
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
USER root
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
