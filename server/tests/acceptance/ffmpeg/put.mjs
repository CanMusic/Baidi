import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { test } from 'node:test';
import { promisify } from 'node:util';

const uploader = process.env.UPLOADER;
const run = promisify(execFile);
const path = '/webrtsp/api/push/streams/stream-1/';
const token = 'only-for-this-stream';
const input = '/tmp/camera.mp4';
const g711 = '/tmp/camera.mov';
execFileSync('ffmpeg', [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '20', '-c:a', 'aac', '-t', '5', input,
]);

execFileSync('ffmpeg', ['-loglevel', 'error', '-i', input, '-c:v', 'copy',
  '-c:a', 'pcm_alaw', '-ar', '8000', g711]);

async function upload({ ca, host = 'localhost', ignore = false, reject, audio = 'aac' } = {}) {
  const requests = [];
  const receive = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: Buffer.concat(chunks) });
    if (reject && req.url.endsWith(reject.file)) {
      if (reject.stall) return;
      if (!reject.code) return req.socket.destroy();
      res.writeHead(reject.code).end();
    } else {
      res.writeHead(204).end();
    }
  };
  const server = ca ? https.createServer({
    cert: readFileSync('/tmp/' + ca + '.pem'), key: readFileSync('/tmp/server.key'),
  }, receive) : http.createServer(receive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = (ca ? 'https' : 'http') + '://' + host + ':' + server.address().port + path;
  const flag = uploader === 'ffmpeg' ? '-tls_verify' : '-hls_tls_verify';
  try {
    const result = await run(uploader, [
      '-loglevel', 'error', '-nostdin', '-i', audio === 'g711' ? g711 : input,
      '-c:v', 'copy', '-bsf:v', 'h264_metadata',
      ...(audio === 'none' ? ['-an'] : ['-c:a', audio === 'aac' ? 'copy' : 'aac']),
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6', '-hls_segment_type', 'fmp4',
      '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', base + '%d.m4s',
      '-method', 'PUT', '-headers', 'Authorization: Bearer ' + token + '\r\n',
      '-timeout', '3', ...(ca && ignore !== null ? [flag, ignore ? '0' : '1'] : []), base + 'index.m3u8',
    ], { timeout: 15000 }).catch(error => error);
    assert.ifError(result.killed ? result : null);
    assert(!result.stderr.includes(token));
    return { requests, code: result.code ?? 0, stderr: result.stderr };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function check({ requests, code, stderr }, hasAudio = true) {
  assert.equal(code, 0, stderr);
  assert.deepEqual(requests.map(req => req.url), [
    'init.mp4', '0.m4s', 'index.m3u8', '1.m4s', 'index.m3u8', '2.m4s', 'index.m3u8',
  ].map(name => path + name));
  for (const { method, auth, url, body } of requests) {
    assert.equal(method, 'PUT');
    assert.equal(auth, 'Bearer ' + token);
    if (url.endsWith('mp4')) {
      assert(body.includes('avc1'));
      assert.equal(body.includes('mp4a'), hasAudio);
    }
    if (url.endsWith('m4s')) assert(body.includes('moof') && body.includes('mdat'));
    if (url.endsWith('m3u8')) assert.match(body.toString(), /#EXT-X-MAP:URI="init.mp4"/);
  }
  assert.match(requests.at(-1).body.toString(), /0\.m4s[\s\S]+1\.m4s[\s\S]+2\.m4s/);
}

test('HTTP 直传初始化段、分片和清单，全部携带任务令牌', async () => check(await upload()));
test('G.711 音轨转为 AAC', async () => check(await upload({ audio: 'g711' })));
test('无音轨时只传视频', async () => check(await upload({ audio: 'none' }), false));
test('HTTPS 未指定证书选项时拒绝未知签发机构', async () => {
  const { code, requests, stderr } = await upload({ ca: 'unknown', ignore: null });
  assert.equal(requests.length, 0, stderr);
  assert.notEqual(code, 0);
  assert.match(stderr, /certificate/i);
});
test('HTTPS 接受可信证书', async () => check(await upload({ ca: 'trusted' })));
for (const [name, config] of [
  ['未知签发机构', { ca: 'unknown' }],
  ['主机名不匹配', { ca: 'trusted', host: '127.0.0.1' }],
]) {
  test('HTTPS 拒绝' + name + '，不发送请求', async () => {
    const { code, requests, stderr } = await upload(config);
    assert.equal(requests.length, 0, stderr);
    assert.notEqual(code, 0);
    assert.match(stderr, /certificate/i);
  });
  test('显式忽略' + name + '时正常上传', async () => check(await upload({ ...config, ignore: true })));
}

for (const [file, status] of [['init.mp4', 401], ['0.m4s', 403], ['index.m3u8', 503], ['2.m4s', 307]]) {
  test(file + ' 上传返回 ' + status + ' 时报告失败', async () => {
    const { requests, code, stderr } = await upload({ ca: 'trusted', reject: { file, code: status } });
    assert.equal(requests.at(-1).url, path + file);
    assert.equal(requests.filter(req => req.url.endsWith(file)).length, 1);
    assert.match(stderr, new RegExp('HTTP error ' + status));
    assert.notEqual(code, 0);
  });
}

test('接收端不响应时，上传在设定的超时后退出', async () => {
  const { code, requests, stderr } = await upload({ ca: 'trusted', reject: { file: 'init.mp4', stall: true } });
  assert.equal(requests.length, 1, stderr);
  assert.notEqual(code, 0);
});

test('分片上传中断时报告失败，接收端恢复后可重新推流', async () => {
  const { code, stderr } = await upload({ reject: { file: '0.m4s' } });
  assert.notEqual(code, 0, stderr);
  check(await upload());
});
