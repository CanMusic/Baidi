#!/bin/sh
set -eu
cd "$(dirname "$0")"
certs=$(mktemp -d)
trap 'rm -rf "$certs"' EXIT

# 每次生成独立的根证书和叶证书。只把服务器密钥和可信根挂入容器。
openssl req -new -newkey rsa:2048 -nodes -subj /CN=localhost \
    -keyout "$certs/server.key" -out "$certs/server.csr" 2>/dev/null
echo "subjectAltName=DNS:localhost" > "$certs/ext"
for root in trusted unknown; do
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$root" \
        -addext basicConstraints=critical,CA:TRUE \
        -keyout "$certs/$root.key" -out "$certs/$root.crt" 2>/dev/null
    openssl x509 -req -in "$certs/server.csr" -days 1 -extfile "$certs/ext" \
        -CA "$certs/$root.crt" -CAkey "$certs/$root.key" -CAcreateserial \
        -out "$certs/$root.pem"
done
chmod 644 "$certs/server.key"
docker run --rm --network none \
    -v "$certs/trusted.crt:/etc/ssl/certs/ca-certificates.crt:ro" \
    -v "$certs/trusted.pem:/tmp/trusted.pem:ro" \
    -v "$certs/unknown.pem:/tmp/unknown.pem:ro" \
    -v "$certs/server.key:/tmp/server.key:ro" \
    -v "$PWD/put.mjs:/tmp/put.mjs:ro" \
    -e UPLOADER="${UPLOADER:-ffmpeg-push}" \
    --entrypoint node "${1:-webrtsp-edge:latest}" --test /tmp/put.mjs
