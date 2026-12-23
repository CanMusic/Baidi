#!/bin/sh
set -eu
cd "$(dirname "$0")"
sed -i "s#http://deb.debian.org#https://deb.debian.org#g" /etc/apt/sources.list.d/debian.sources
apt-get -o Acquire::Retries=3 update
apt-get install -y --no-install-recommends libgnutls28-dev xz-utils pkg-config
curl -fSL --retry 3 https://ffmpeg.org/releases/ffmpeg-8.0.1.tar.xz -o ffmpeg.tar.xz
echo '05ee0b03119b45c0bdb4df654b96802e909e0a752f72e4fe3794f487229e5a41  ffmpeg.tar.xz' | sha256sum -c -
tar -xf ffmpeg.tar.xz
cd ffmpeg-8.0.1
git apply ../hls-put.patch

# 只构建推流所需的输入、编解码器和输出。原 FFmpeg 继续负责录像和预览。
./configure --disable-autodetect --disable-doc --disable-debug --disable-x86asm \
    --disable-ffplay --disable-ffprobe --disable-everything --enable-gnutls \
    --enable-protocol=file,https,http,tcp,udp,rtp \
    --enable-demuxer=rtsp,mov --enable-muxer=hls,mp4 \
    --enable-parser=h264,aac,opus,mpegaudio --enable-bsf=aac_adtstoasc,extract_extradata,h264_metadata \
    --enable-decoder=h264,aac,aac_latm,pcm_alaw,pcm_mulaw,pcm_s16be,pcm_s16le,opus,mp3,mp2,adpcm_g726,adpcm_g726le \
    --enable-encoder=aac --enable-filter=aresample
make -j"$(nproc)" ffmpeg
install -D ffmpeg /out/ffmpeg-push
