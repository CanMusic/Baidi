FROM node:24.22.1-bookworm-slim AS build
WORKDIR /opt/baidi
RUN corepack enable
COPY package.json ./
COPY server/package.json server/pnpm-lock.yaml server/
COPY web/package.json web/pnpm-lock.yaml web/
RUN pnpm --dir server install --frozen-lockfile && pnpm --dir web install --frozen-lockfile
COPY . .
RUN pnpm run build

FROM node:24.22.1-bookworm-slim AS runtime
ENV NODE_ENV=production BAIDI_MODE=server
WORKDIR /opt/baidi
RUN corepack enable
COPY package.json ./
COPY server/package.json server/pnpm-lock.yaml server/
RUN pnpm --dir server install --frozen-lockfile --prod \
    && pnpm store prune \
    && install -d -o node -g node -m 0700 /data /home/node/.config/totp
COPY --from=build /opt/baidi/server/dist ./server/dist
COPY --from=build /opt/baidi/web/dist ./web/dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=12 CMD node -e "fetch('http://127.0.0.1:8080'+(process.env.WEBRTSP_BASE_PATH||'').replace(/\/$/,'')+'/api/health').then(r=>process.exit(r.ok?0:1))"
CMD ["node", "server/dist/index.js", "--container"]
