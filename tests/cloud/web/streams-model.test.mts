import assert from 'node:assert/strict'
import test from 'node:test'
import { canPlay, visibleStreams } from '../../../apps/cloud/web/src/streams/model.ts'
import type { Stream } from '../../../apps/cloud/web/src/api.ts'

const streams: Stream[] = [
  { id: 'cascade:node-a:CAM001', name: '入口', nodeId: 'node-a', nodeName: '东区', connected: true, reconnecting: false, available: true, streaming: false },
  { id: 'cascade:node-b:CAM002', name: '出口', nodeId: 'node-b', nodeName: '西区', connected: false, reconnecting: true, available: true, streaming: true },
  { id: 'cascade:node-b:CAM003', name: '仓库', nodeId: 'node-b', nodeName: '西区', connected: false, reconnecting: false, available: false, streaming: false },
]

test('Cloud 视频源列表按节点和关键词筛选', () => {
  assert.deepEqual(visibleStreams(streams, ' 西区 ', ['node-b']).map(item => item.id), [
    'cascade:node-b:CAM002', 'cascade:node-b:CAM003',
  ])
  assert.deepEqual(visibleStreams(streams, 'cam001').map(item => item.name), ['入口'])
  assert.equal(visibleStreams(streams, '', []).length, 0)
})

test('Cloud 视频源可播放状态要求可用且节点在线或正在重连', () => {
  assert.equal(canPlay(streams[0]), true)
  assert.equal(canPlay(streams[1]), true)
  assert.equal(canPlay(streams[2]), false)
  assert.equal(canPlay({ ...streams[1], streaming: false }), false)
})
