FROM node:24.22.1-bookworm-slim AS build
WORKDIR /opt/webrtsp/apps/cloud
COPY apps/cloud/package*.json ./
COPY apps/cloud/server/package.json server/
COPY apps/cloud/web/package.json web/
RUN npm ci --no-audit --no-fund -w @webrtsp/cloud-server -w @webrtsp/cloud-web
COPY apps/cloud ./
RUN npm run build

FROM node:24.22.1-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /opt/webrtsp/apps/cloud
COPY apps/cloud/package*.json ./
COPY apps/cloud/server/package.json server/
COPY apps/cloud/web/package.json web/
RUN npm ci --omit=dev --no-audit --no-fund -w @webrtsp/cloud-server \
    && npm cache clean --force \
    && install -d -o node -g node -m 0700 /data
WORKDIR /opt/webrtsp
COPY --from=build /opt/webrtsp/apps/cloud/server/dist ./apps/cloud/server/dist
COPY --from=build /opt/webrtsp/apps/cloud/web/dist ./apps/cloud/web/dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=12 CMD node -e "fetch('http://127.0.0.1:8080'+(process.env.WEBRTSP_BASE_PATH||'').replace(/\/$/,'')+'/api/health').then(r=>process.exit(r.ok?0:1))"
CMD ["node", "apps/cloud/server/dist/index.js", "--container"]
