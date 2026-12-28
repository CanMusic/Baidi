FROM node:24.22.1-bookworm-slim AS build
WORKDIR /opt/baidi
RUN corepack enable
COPY package.json ./
COPY server/package.json server/pnpm-lock.yaml server/
COPY web/package.json web/pnpm-lock.yaml web/
RUN pnpm --dir server install --frozen-lockfile && pnpm --dir web install --frozen-lockfile
COPY . .
RUN pnpm run build

FROM --platform=$BUILDPLATFORM golang:1.26.0-bookworm AS go2rtc-build
WORKDIR /src
RUN git init && git remote add origin https://github.com/AlexxIT/go2rtc.git \
    && git fetch --depth 1 origin e220416fd477324be6d4e85491b1b2903a8bf4ee \
    && git checkout --detach FETCH_HEAD
COPY deploy/go2rtc/*.patch /tmp/webrtsp/
ARG TARGETOS TARGETARCH
RUN git apply /tmp/webrtsp/*.patch \
    && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -o /out/go2rtc .

FROM mwader/static-ffmpeg:8.0.1@sha256:252705ff88532fa338e7065c21792756552f8fe7c212f84bc503d3c340689594 AS media
FROM golang:1.26.0-bookworm AS ffmpeg-push-build
COPY deploy/ffmpeg/build.sh deploy/ffmpeg/*.patch /tmp/push/
RUN sh /tmp/push/build.sh

FROM node:24.22.1-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /opt/baidi
RUN corepack enable
COPY package.json ./
COPY server/package.json server/pnpm-lock.yaml server/
RUN pnpm --dir server install --frozen-lockfile --prod \
    && pnpm store prune \
    && install -d -o node -g node -m 0700 /data /recordings /media
COPY --from=build /opt/baidi/server/dist ./server/dist
COPY --from=build /opt/baidi/web/dist ./web/dist
COPY --from=ffmpeg-push-build /out/ffmpeg-push /usr/local/bin/
COPY --from=media /ffmpeg /ffprobe /usr/local/bin/
COPY --from=go2rtc-build /out/go2rtc /usr/local/bin/go2rtc
COPY --from=go2rtc-build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY deploy/run.mjs deploy/go2rtc.yaml ./deploy/
USER node
EXPOSE 8080 8555/tcp 8555/udp 8556/tcp
HEALTHCHECK --interval=5s --timeout=3s --retries=12 CMD ["node", "deploy/run.mjs", "--healthcheck"]
CMD ["node", "deploy/run.mjs"]
