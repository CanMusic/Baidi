import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ffmpegMedia } from '../../../apps/edge/server/dist/recordings/media.js';

test('媒体进程按音轨选择封装方式，仅在推进帧时更新状态', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'webrtsp-media-'));
  const previousPath = process.env.PATH;
  process.env.PATH = dir + ':' + previousPath;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'ffprobe'), `#!/bin/sh
for last; do :; done
case "$last" in
  *av) echo aac;;
  *g711) echo pcm_mulaw;;
  *good.mp4) echo '{"streams":[{"codec_name":"h264"}],"format":{"duration":"2.5"}}';;
  *audio.mp4) echo '{"streams":[],"format":{"duration":"2.5"}}';;
  *empty.mp4) echo '{"streams":[{"codec_name":"h264"}],"format":{"duration":"0.0"}}';;
  *other-codec.mp4) echo '{"streams":[{"codec_name":"hevc"}],"format":{"duration":"2.5"}}';;
  *missing-duration.mp4) echo '{"streams":[{"codec_name":"h264"}],"format":{"duration":"N/A"}}';;
  *missing-codec.mp4) echo '{"streams":[{}],"format":{"duration":"2.5"}}';;
  *bad.mp4) echo '[mov,mp4,m4a,3gp,3g2,mj2 @ 0x1] moov atom not found' >&2; echo "$last: Invalid data found when processing input" >&2; exit 1;;
  *io.mp4) echo "$last: Input/output error" >&2; exit 1;;
  *mixed.mp4) echo 'Input/output error' >&2; echo "$last: Invalid data found when processing input" >&2; exit 1;;
  *malformed.mp4) echo '{';;
  *shape.mp4) echo '{"streams":false}';;
  *signal.mp4) kill -TERM $$;;
  *) exit 1;;
esac
`, { mode: 0o700 });
  await writeFile(join(dir, 'ffmpeg'), `#!/bin/sh
printf "%s\\n" "$@" > arguments
printf "frame=1\\nframe=1\\nframe=2\\n"
read answer
printf "%s" "$answer" > stopped
`, { mode: 0o700 });
  const media = ffmpegMedia(6);
  for (const [source, codec] of [['av', 'copy'], ['g711', 'aac'], ['unknown', 'aac']]) {
    let frames = 0;
    let reached;
    const ready = new Promise(resolve => { reached = resolve; });
    const worker = media.start({ url: 'rtsp://example/' + source, directory: dir, onProgress() {
      if (++frames === 2) reached();
    } });
    const deadline = AbortSignal.timeout(3000);
    const timeout = new Promise((_, reject) => {
      deadline.addEventListener('abort', () => reject(new Error('媒体进度未出现')));
    });
    try { await Promise.race([ready, timeout]); }
    finally { worker.stop(); assert.deepEqual(await worker.finished, { outcome: 'stopped' }); }
    assert.equal(frames, 2);
    const args = (await readFile(join(dir, 'arguments'), 'utf8')).split('\n');
    assert.equal(args[args.indexOf('-c:a') + 1], codec);
    assert.equal(args[args.indexOf('-segment_time') + 1], '6');
    assert.equal(await readFile(join(dir, 'stopped'), 'utf8'), 'q');
  }
  assert.equal(await media.inspectFile(join(dir, 'good.mp4')), 2.5);
  for (const file of ['audio.mp4', 'bad.mp4', 'empty.mp4', 'other-codec.mp4']) {
    assert.equal(await media.inspectFile(join(dir, file)), null, file);
  }
  for (const file of ['io.mp4', 'mixed.mp4', 'malformed.mp4', 'shape.mp4', 'signal.mp4', 'unknown.mp4', 'missing-duration.mp4', 'missing-codec.mp4']) {
    assert.equal(await media.inspectFile(join(dir, file)), 'unavailable', file);
  }
  await unlink(join(dir, 'ffprobe'));
  process.env.PATH = dir;
  assert.equal(await media.inspectFile(join(dir, 'good.mp4')), 'unavailable');
});

test('媒体进程区分启动错误、异常退出和主动停止，结果不含命令路径及标准错误', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'webrtsp-media-exit-'));
  const previousPath = process.env.PATH;
  process.env.PATH = dir;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(dir, { recursive: true, force: true });
  });
  const media = ffmpegMedia(6);
  const start = () => media.start({ url: 'rtsp://operator:secret@example/stream', directory: dir, onProgress() {} });
  assert.deepEqual(await start().finished, { outcome: 'spawn-error', failure: { kind: 'internal', code: 'ENOENT' } });
  await writeFile(join(dir, 'ffmpeg'), '#!/bin/sh\necho secret >&2\nexit 9\n', { mode: 0o700 });
  assert.deepEqual(await start().finished, { outcome: 'exit', exitCode: 9, signal: null });
  const stopped = start();
  stopped.stop();
  assert.deepEqual(await stopped.finished, { outcome: 'stopped' });
});
