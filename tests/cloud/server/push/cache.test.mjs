import assert from 'node:assert/strict';
import test from 'node:test';
import { MediaCache, streamBytes, cacheBytes } from '../../../../apps/cloud/server/dist/push/cache.js';

/** 构造指定起点、片数和时长的单码率清单。 */
function playlist(start, count, duration = 2) {
  return Buffer.from('#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:' +
    start + '\n#EXT-X-MAP:URI="init.mp4"\n' + Array.from({ length: count }, (_, i) =>
    `#EXTINF:${duration}.000000,\n${start + i}.m4s\n`).join(''));
}

test('清单只引用已到齐的文件，拒绝外部地址和冲突内容，不回退到旧清单', () => {
  const cache = new MediaCache('job');
  const put = (file, data) => cache.put(file, Buffer.from(data), 100);
  const publish = data => put('index.m3u8', data);
  const first = playlist(0, 1);
  assert.throws(() => publish(first), { code: 'MEDIA_INCOMPLETE' });
  put('init.mp4', 'init');
  put('init.mp4', 'init');
  assert.throws(() => put('init.mp4', 'replacement'), { code: 'MEDIA_CONFLICT' });
  assert.throws(() => put('0.m4s', ''), { code: 'INVALID_MEDIA' });
  assert.throws(() => publish(first), { code: 'MEDIA_INCOMPLETE' });
  put('0.m4s', '0');
  assert.throws(() => cache.read('job-0.m4s', 100), { code: 'MEDIA_NOT_FOUND' });
  publish(first);
  const original = cache.read('index.m3u8', 100);
  assert.match(original.toString(), /URI="job-init.mp4"/);
  for (const invalid of ['#EXTM3U', 'bad', playlist(0, 7), playlist(0, 1, 0),
    first.toString().replace('0.m4s', 'https://example.org/0.m4s'),
    first.toString().replace('0.m4s', '#EXT-X-DISCONTINUITY\n0.m4s'),
    first.toString() + '#EXT-X-MAP:URI="init.mp4"\n',
    first.toString() + '#EXT-X-KEY:METHOD=AES-128,URI="key"\n', Buffer.alloc(16_385)]) {
    assert.throws(() => publish(invalid), { code: 'INVALID_PLAYLIST' });
  }
  assert.equal(cache.read('index.m3u8', 101), original);
  put('1.m4s', '1');
  publish(playlist(1, 1));
  publish(first);
  assert.match(cache.read('index.m3u8', 101).toString(), /job-1.m4s/);
  assert.equal(cache.read('job-0.m4s', 4099).toString(), '0');
  assert.throws(() => cache.read('job-0.m4s', 4100), { code: 'MEDIA_NOT_FOUND' });
});

test('单路上限、孤立分片回收及重复清单不会扩展更新时间', () => {
  const cache = new MediaCache('id');
  cache.put('0.m4s', Buffer.alloc(streamBytes), 100);
  assert.throws(() => cache.put('init.mp4', Buffer.from('x'), 100), { code: 'CACHE_FULL' });
  cache.collect(30_100);
  assert.equal(cache.bytes, 0);
  cache.put('init.mp4', Buffer.from('i'), 31_000);
  cache.put('1.m4s', Buffer.from('m'), 31_000);
  cache.put('index.m3u8', playlist(1, 1), 31_000);
  cache.put('index.m3u8', playlist(1, 1), 32_000);
  assert.equal(cache.updated, 31_000);
});

test('按每路 4 Mbps 视频和 128 kbps 音频、20 路持续滚动缓存测算容量', t => {
  const streams = Array.from({ length: 20 }, (_, i) => new MediaCache('d'.repeat(34) + i));
  let peak = 0;
  for (const stream of streams) stream.put('init.mp4', Buffer.alloc(4096), 1);
  for (let i = 0; i < 25; i++) {
    const now = 1 + 2000 * i;
    for (const stream of streams) {
      stream.put(i + '.m4s', Buffer.alloc(1_032_000, i), now);
      stream.put('index.m3u8', playlist(Math.max(0, i - 5), Math.min(i + 1, 6)), now);
    }
    peak = Math.max(peak, streams.reduce((sum, stream) => sum + stream.bytes, 0));
  }
  t.diagnostic(`20 路峰值合计 ${peak} 字节，单路峰值 ${Math.max(...streams.map(stream => stream.bytes))} 字节`);
  assert.ok(peak < cacheBytes && 20 * streamBytes <= cacheBytes);
  for (const stream of streams) {
    assert.ok(stream.bytes >= 13 * 1_032_000 && stream.bytes < 14 * 1_032_000);
    assert.equal(stream.read(stream.id + '-12.m4s', 48_001)[0], 12);
    assert.throws(() => stream.read(stream.id + '-11.m4s', 48_001), { code: 'MEDIA_NOT_FOUND' });
  }
});
