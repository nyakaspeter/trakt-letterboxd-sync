# The dependencies are plain JavaScript, so one install serves every platform.
FROM --platform=$BUILDPLATFORM node:24-trixie-slim AS modules
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-trixie-slim
LABEL org.opencontainers.image.source=https://github.com/nyakaspeter/trakt-letterboxd-sync
RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium tigervnc-standalone-server fonts-noto-core ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=modules /app/node_modules node_modules
COPY package.json entrypoint.sh ./
COPY server server
COPY bridge bridge
COPY web web
RUN mkdir /data && chown node:node /data
ENV DATA_DIR=/data NODE_ENV=production
VOLUME /data
EXPOSE 8080
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["tini", "--", "/app/entrypoint.sh"]
CMD ["node", "server/index.js"]
