import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Engine } from '../../../apps/edge/server/dist/streams/engine.js';
import { StreamStore } from '../../../apps/edge/server/dist/streams/store.js';

const exec = promisify(execFile);

test('通过本地 RTSP 解码 H264 并等比缩小 JPEG 首帧', async t => {
  await t.test('横画面的宽度上限为 960', child => verifyPreview(child, '1280x640', '960x480'));
  await t.test('竖画面的高度上限为 540', child => verifyPreview(child, '800x1200', '360x540'));
});

async function verifyPreview(t, size, expected) {
  let encoded;
  try {
    ({ stdout: encoded } = await exec('ffmpeg', [
      '-f', 'lavfi', '-i', 'color=blue:size=' + size + ':rate=10',
      '-t', '3', '-c:v', 'libx264', '-threads', '1',
      '-tune', 'zerolatency', '-f', 'h264', 'pipe:1',
    ], { encoding: 'buffer', timeout: 4000 }));
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('本机缺少 FFmpeg');
    throw error;
  }
  const rtsp = await listen(t, rtspFixture(encoded));
  const active = new Set();
  const http = await listen(t, createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'PUT') active.add(url.searchParams.get('name'));
    if (req.method === 'DELETE') active.delete(url.searchParams.get('src'));
    res.end();
  }));
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const engine = new Engine(`http://127.0.0.1:${http}`, store, { info() {}, warn() {} });
  const jpeg = await engine.verifyVideo(
    { rtspUrl: 'rtsp://192.168.30.10/main', transport: 'tcp' },
    `rtsp://127.0.0.1:${rtsp}/`, AbortSignal.timeout(12000),
  );
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  assert.equal(active.size, 0);
  const decoding = exec('ffmpeg', [
    '-hide_banner', '-loglevel', 'info', '-i', 'pipe:0', '-frames:v', '1', '-f', 'null', '-',
  ], { timeout: 4000 });
  decoding.child.stdin.end(jpeg);
  const { stderr } = await decoding;
  assert.match(stderr, new RegExp('Video: mjpeg.*' + expected));
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

function rtspFixture(encoded) {
  const units = encoded.toString('latin1').split(/\x00\x00(?:\x00)?\x01/).slice(1)
    .map(unit => Buffer.from(unit, 'latin1'));
  const parameters = units.filter(unit => [7, 8].includes(unit[0] & 31))
    .map(unit => unit.toString('base64')).join(',');
  const sdp = [
    'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=fixture', 't=0 0', 'a=control:*',
    'm=video 0 RTP/AVP 96', 'a=rtpmap:96 H264/90000',
    'a=fmtp:96 packetization-mode=1;sprop-parameter-sets=' + parameters, 'a=control:trackID=0', '',
  ].join('\r\n');
  return createServer(socket => {
    let requests = '';
    socket.on('data', data => {
      requests += data.toString('latin1');
      const end = requests.indexOf('\r\n\r\n');
      if (end < 0) return;
      const request = requests.slice(0, end);
      requests = requests.slice(end + 4);
      const [method, url] = request.split(' ');
      const sequence = /^CSeq:\s*(\d+)$/mi.exec(request)[1];
      const response = ['RTSP/1.0 200 OK', 'CSeq: ' + sequence];
      if (method === 'SETUP') response.push('Session: 1', 'Transport: RTP/AVP/TCP;unicast;interleaved=0-1');
      if (method === 'PLAY') response.push('Session: 1', 'RTP-Info: url=' + url + '/trackID=0;seq=1;rtptime=0');
      if (method === 'DESCRIBE') {
        response.push('Content-Type: application/sdp', 'Content-Base: ' + url + '/', 'Content-Length: ' + sdp.length);
      }
      socket.write(response.join('\r\n') + '\r\n\r\n' + (method === 'DESCRIBE' ? sdp : ''));
      if (method === 'PLAY') sendVideo(socket, units);
    });
  });
}

function sendVideo(socket, units) {
  let timestamp = 0;
  units.forEach((unit, index) => {
    const frame = [1, 5].includes(unit[0] & 31);
    const header = Buffer.alloc(16);
    header[0] = 0x24;
    header.writeUInt16BE(12 + unit.length, 2);
    header[4] = 0x80;
    header[5] = frame ? 0xe0 : 96;
    header.writeUInt16BE(index + 1, 6);
    header.writeUInt32BE(timestamp, 8);
    header.writeUInt32BE(1, 12);
    socket.write(Buffer.concat([header, unit]));
    if (frame) timestamp += 9000;
  });
}
