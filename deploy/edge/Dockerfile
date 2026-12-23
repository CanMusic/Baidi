FROM node:24.22.1-bookworm-slim AS build
WORKDIR /opt/webrtsp/apps/edge
COPY apps/edge/package*.json ./
COPY apps/edge/server/package.json server/
COPY apps/edge/web/package.json web/
RUN npm ci --no-audit --no-fund -w @webrtsp/edge-server -w @webrtsp/edge-web
COPY apps/edge ./
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.26.0-bookworm AS go2rtc-build
WORKDIR /src
RUN git init && git remote add origin https://github.com/AlexxIT/go2rtc.git \
    && git fetch --depth 1 origin e220416fd477324be6d4e85491b1b2903a8bf4ee \
    && git checkout --detach FETCH_HEAD
COPY deploy/edge/go2rtc/*.patch /tmp/webrtsp/
ARG TARGETOS TARGETARCH
RUN git apply /tmp/webrtsp/*.patch \
    && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -o /out/go2rtc .

FROM mwader/static-ffmpeg:8.0.1@sha256:252705ff88532fa338e7065c21792756552f8fe7c212f84bc503d3c340689594 AS media

FROM golang:1.26.0-bookworm AS ffmpeg-push-build
COPY deploy/edge/ffmpeg/build.sh deploy/edge/ffmpeg/*.patch /tmp/push/
RUN sh /tmp/push/build.sh

FROM node:24.22.1-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /opt/webrtsp/apps/edge
COPY apps/edge/package*.json ./
COPY apps/edge/server/package.json server/
COPY apps/edge/web/package.json web/
RUN npm ci --omit=dev --no-audit --no-fund -w @webrtsp/edge-server \
    && npm cache clean --force \
    && install -d -o node -g node -m 0700 /data /recordings
WORKDIR /opt/webrtsp
COPY --from=build /opt/webrtsp/apps/edge/server/dist ./apps/edge/server/dist
COPY --from=build /opt/webrtsp/apps/edge/web/dist ./apps/edge/web/dist
COPY --from=ffmpeg-push-build /out/ffmpeg-push /usr/local/bin/
COPY --from=media /ffmpeg /ffprobe /usr/local/bin/
COPY --from=go2rtc-build /out/go2rtc /usr/local/bin/go2rtc
COPY --from=go2rtc-build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY deploy/edge/run.mjs deploy/edge/go2rtc.yaml ./deploy/edge/
USER node
EXPOSE 8080 8555/tcp 8555/udp
HEALTHCHECK --interval=5s --timeout=3s --retries=12 CMD ["node", "deploy/edge/run.mjs", "--healthcheck"]
CMD ["node", "deploy/edge/run.mjs"]
