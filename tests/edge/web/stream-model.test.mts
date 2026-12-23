import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  playbackLinks, playbackUrl, recordingStatusLabels, streamPayload, withManualRecording, withUpdatedStream,
  type Stream, type StreamRow, type StreamPage,
} from '../../../apps/edge/web/src/streams/model.ts'
import { useListStore } from '../../../apps/edge/web/src/streams/store.ts'
import { parseStreamJson } from '../../../apps/edge/web/src/streams/json.ts'

test('视频源列表默认每页显示 20 条', () => {
  assert.equal(useListStore.getState().pageSize, 20)
})

test('视频源 JSON 导入可读取超过 5000 条的导出内容', () => {
  const source = { name: '门厅', rtspUrl: 'rtsp://camera/live', enabled: true, transport: 'tcp', pullMode: 'always' }
  const streams = Array.from({ length: 5001 }, (_, index) => ({ token: `camera-${index}`, ...source }))
  assert.deepEqual(parseStreamJson({ version: 1, streams }), streams)
})

test('视频源 JSON 导入拒绝不支持的版本和无效字段', () => {
  assert.throws(() => parseStreamJson({ version: 2, streams: [] }), /不支持/)
  assert.throws(() => parseStreamJson({ version: 1, streams: [{ token: 'bad token' }] }), /字段无效/)
})

/** 启停接口只返回视频源本身，列表中的连接与收藏状态必须保留。 */
test('启停响应只更新目标行，启用且已连接时才允许预览', () => {
  const result: Stream = {
    token: 'lobby', name: '门厅', enabled: true, rtspUrl: 'rtsp://camera/live', transport: 'tcp',
    pullMode: 'on-demand', createdAt: '', updatedAt: '', recordingCount: 0, recordingState: 'idle',
    manualRecordingId: null, status: { state: 'idle', clients: 0, videoCodec: null, audioCodec: null, width: null, height: null },
  }
  const stream: StreamRow = {
    ...result, kind: 'local', enabled: false, favorite: true, connected: true, playable: false,
  }
  const other = { ...stream, token: 'yard' }
  const page: StreamPage = { items: [stream, other], total: 2, page: 1, pageSize: 20 }
  const enabled = withUpdatedStream(page, result)!
  assert.deepEqual(enabled.items[0], { ...stream, enabled: true, playable: true })
  assert.equal(enabled.items[1], other)
  assert.equal(stream.enabled, false)
  assert.equal(withUpdatedStream(enabled, { ...result, enabled: false })?.items[0].playable, false)

  const offline = { ...page, items: [{ ...stream, connected: false }] }
  assert.equal(withUpdatedStream(offline, result)?.items[0].playable, false)
  assert.deepEqual(withUpdatedStream(page, { ...result, token: 'another-page' }), page)
  assert.equal(withUpdatedStream(undefined, result), undefined)
})

test('手动录像创建后立即更新状态和会话标识', () => {
  const stream = {
    kind: 'local', favorite: false, token: 'lobby', recordingCount: 0, recordingState: 'idle', manualRecordingId: null,
  } as StreamRow
  const other = { ...stream, token: 'yard' }
  const page: StreamPage = { items: [stream, other], total: 2, page: 1, pageSize: 20 }
  const session = { id: 'manual-1', status: 'starting' as const }

  const starting = withManualRecording(page, 'lobby', session)!
  assert.ok(starting.items[0].kind === 'local')
  assert.equal(starting.items[0].recordingCount, 1)
  assert.equal(starting.items[0].recordingState, 'pending')
  assert.equal(starting.items[0].manualRecordingId, 'manual-1')
  assert.equal(starting.items[1], other)
  assert.equal(recordingStatusLabels[starting.items[0].recordingState], '待录像')
  assert.equal(withManualRecording(starting, 'lobby', session), starting)
  assert.equal(withManualRecording(page, 'missing', session), page)
  assert.equal(withManualRecording(undefined, 'lobby', session), undefined)

  const recording = withManualRecording(starting, 'lobby', { ...session, status: 'recording' })!
  assert.ok(recording.items[0].kind === 'local')
  assert.equal(recording.items[0].recordingCount, 1)
  assert.equal(recordingStatusLabels[recording.items[0].recordingState], '录像中')
  assert.equal(withManualRecording(recording, 'lobby', session), recording)
  const scheduled: StreamPage = { ...page, items: [{ ...stream, recordingCount: 1, recordingState: 'recording' }] }
  const combined = withManualRecording(scheduled, 'lobby', session)!
  assert.ok(combined.items[0].kind === 'local')
  assert.equal(combined.items[0].recordingState, 'recording')
  assert.equal(combined.items[0].recordingCount, 2)
})

test('编辑名称时仅提交名称，保留他人更改的传输协议和启用状态', () => {
  assert.deepEqual(streamPayload({ token: 'lobby', name: ' 门厅 ', rtspUrl: 'rtsp://camera/main', pullMode: 'on-demand', transport: 'tcp', enabled: true }, {
    name: '入口', rtspUrl: 'rtsp://camera/main', pullMode: 'on-demand', transport: 'tcp', enabled: true,
  }), {
    name: '门厅',
  })
})

test('未编辑任何字段时不写入视频源', () => {
  assert.deepEqual(streamPayload({ token: 'lobby', name: '门厅', rtspUrl: 'rtsp://camera/main', pullMode: 'on-demand', transport: 'tcp', enabled: true }, {
    name: '门厅', rtspUrl: 'rtsp://camera/main', pullMode: 'on-demand', transport: 'tcp', enabled: true,
  }), {})
})

test('编辑地址和启用状态时只提交实际变化', () => {
  assert.deepEqual(streamPayload({ token: 'lobby', name: '门厅', rtspUrl: ' rtsp://camera/new ', pullMode: 'on-demand', transport: 'udp', enabled: false }, {
    name: '门厅', rtspUrl: 'rtsp://camera/main', pullMode: 'on-demand', transport: 'udp', enabled: true,
  }), { rtspUrl: 'rtsp://camera/new', enabled: false })
})

test('新增时提交视频源标识和原始地址', () => {
  assert.deepEqual(streamPayload({ token: ' lobby ', name: '门厅', rtspUrl: ' rtsp://camera/main ', pullMode: 'always', transport: 'udp', enabled: false }), {
    token: 'lobby', name: '门厅', rtspUrl: 'rtsp://camera/main', pullMode: 'always', transport: 'udp', enabled: false,
  })
})

test('切换拉流方式时只提交拉流方式', () => {
  const original = { token: 'lobby', name: '门厅', rtspUrl: 'rtsp://user:password@camera/main', transport: 'tcp', enabled: true, pullMode: 'on-demand' } as const
  assert.deepEqual(streamPayload({ ...original, pullMode: 'always' }, original), { pullMode: 'always' })
})

test('对外地址查询未成功时不生成播放链接', () => {
  assert.deepEqual(playbackLinks('lobby', { status: 'loading' }, 'http://local'), [])
  assert.deepEqual(playbackLinks('lobby', { status: 'failed', error: '查询失败' }, 'http://local'), [])
})

test('对外地址仅在查询成功并明确无配置时使用当前入口', () => {
  assert.equal(playbackLinks('lobby', { status: 'ready', publicUrl: null }, 'http://local')[0]?.url, 'http://local/rtc.html?token=lobby&autoplay=true')
  assert.equal(playbackLinks('lobby', { status: 'ready', publicUrl: 'https://video.example' }, 'http://local')[1]?.url, 'https://video.example/mse.html?token=lobby&autoplay=true')
})

test('播放地址保留对外路径前缀并正确编码标识', () => {
  const url = new URL(playbackUrl('a&b', 'mse', 'https://video.example/gateway', 'http://local'))
  assert.equal(url.pathname, '/gateway/mse.html')
  assert.equal(url.searchParams.get('token'), 'a&b')
  assert.equal(url.searchParams.get('autoplay'), 'true')
})
