import { test } from 'node:test'
import assert from 'node:assert/strict'
import { api } from '../../web/src/api.ts'
import { daysLabel, formatDuration, matchesKeyword, planPayload, recordingsPath, recordingsView } from '../../web/src/recordings/model.ts'

test('视频源录像入口保留准确的筛选标识', () => {
  assert.equal(recordingsPath('sessions', '门口&a'), '/recordings?tab=sessions&token=%E9%97%A8%E5%8F%A3%26a')
  assert.equal(recordingsPath('files'), '/recordings?tab=files')
  assert.equal(recordingsView('missing'), 'sessions')
})

test('跨午夜计划保留原始时间并按开始日排序去重', () => {
  assert.deepEqual(planPayload({ token: 'door', name: ' 夜间 ', enabled: true, days: [7, 1, 7], startTime: '22:00', endTime: '06:00' }), {
    token: 'door', name: '夜间', enabled: true, days: [1, 7], startTime: '22:00', endTime: '06:00',
  })
  assert.equal(daysLabel([1, 2, 3, 4, 5, 6, 7]), 'Daily')
  assert.equal(daysLabel([7, 1]), 'Mon, Sun')
})

test('拒绝无重复日期、无效时间和起止时间相同的计划', () => {
  const plan = { token: 'door', name: '夜间', enabled: false, days: [1], startTime: '22:00', endTime: '06:00' }
  assert.throws(() => planPayload({ ...plan, days: [] }), /at least one day/)
  assert.throws(() => planPayload({ ...plan, startTime: '24:00' }), /valid time/)
  assert.throws(() => planPayload({ ...plan, endTime: '22:00' }), /must differ/)
  assert.throws(() => planPayload({ ...plan, name: '   ' }), /schedule name/)
  assert.throws(() => planPayload({ ...plan, token: '' }), /at least one stream/)
})

test('录像时长支持超过一小时并处理缺失值', () => {
  assert.equal(formatDuration(65.9), '01:05')
  assert.equal(formatDuration(3700), '1:01:40')
  assert.equal(formatDuration(null), '—')
})

test('录像接口逐路开始和停止，并正确编码文件查询与下载', async context => {
  const calls: Array<{ url: string; method: string; body?: BodyInit | null }> = []
  context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push({ url, method: options.method ?? 'GET', body: options.body })
    return options.method === 'DELETE' || url.endsWith('/stop')
      ? new Response(null, { status: 204 })
      : Response.json({ items: [] })
  })
  await api.recordingSessions('a&b')
  await api.startRecording('a&b')
  await api.stopRecording('a/b')
  await api.recordingFiles('门 口', 'a&b', 2, 10, undefined, {
    kind: 'scheduled', from: '2026-01-02T03:00:00.000Z', to: '2026-01-02T04:00:00.000Z',
  })
  await api.renameRecording('a/b', '门厅')
  await api.removeRecordingFile('a/b')
  assert.deepEqual(calls, [
    { url: '/api/recordings/sessions?token=a%26b', method: 'GET', body: undefined },
    { url: '/api/recordings/sessions', method: 'POST', body: '{"token":"a&b"}' },
    { url: '/api/recordings/sessions/a%2Fb/stop', method: 'POST', body: undefined },
    { url: '/api/recordings/files?q=%E9%97%A8+%E5%8F%A3&page=2&pageSize=10&token=a%26b&kind=scheduled&from=2026-01-02T03%3A00%3A00.000Z&to=2026-01-02T04%3A00%3A00.000Z', method: 'GET', body: undefined },
    { url: '/api/recordings/files/a%2Fb', method: 'PATCH', body: '{"name":"门厅"}' },
    { url: '/api/recordings/files/a%2Fb', method: 'DELETE', body: undefined },
  ])
  assert.equal(api.recordingContent('a/b'), '/api/recordings/files/a%2Fb/content')
  assert.equal(api.recordingContent('a/b', true), '/api/recordings/files/a%2Fb/content?download=true')
})

test('录像计划更新传入日程与启用状态，接口保留具体错误', async context => {
  const bodies: unknown[] = []
  context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    bodies.push([url, options.method, options.body && JSON.parse(String(options.body))])
    return options.method === 'POST'
      ? Response.json({ error: { message: 'Stream not found.' } }, { status: 404 })
      : new Response(null, { status: 204 })
  })
  const plan = { token: 'door', name: '夜间', enabled: false, days: [1], startTime: '22:00', endTime: '06:00' }
  await api.updateRecordingPlan('p1', plan)
  await api.setRecordingPlanEnabled('p/1', true)
  await api.removeRecordingPlan('p1')
  await assert.rejects(api.createRecordingPlan(plan), /Stream not found/)
  assert.deepEqual(bodies, [
    ['/api/recordings/plans/p1', 'PUT', plan],
    ['/api/recordings/plans/p%2F1', 'PATCH', { enabled: true }],
    ['/api/recordings/plans/p1', 'DELETE', undefined],
    ['/api/recordings/plans', 'POST', plan],
  ])
})

test('录像关键词搜索忽略大小写与首尾空白', () => {
  assert.equal(matchesKeyword(' CAmeRa ', '正门', 'camera-west'), true)
  assert.equal(matchesKeyword('  ', '正门'), true)
  assert.equal(matchesKeyword('后门', '正门', 'camera-west'), false)
})

test('多选视频源后只发送一次包含所有源的批量创建请求', async context => {
  const calls: Array<{ url: string; method: string; body: unknown }> = []
  context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push({ url, method: options.method ?? 'GET', body: JSON.parse(String(options.body)) })
    return Response.json({ items: [] }, { status: 201 })
  })
  const plan = { name: '双源计划', enabled: true, days: [1], startTime: '08:00', endTime: '20:00' }
  await api.createRecordingPlans({ ...plan, token: 'door' }, ['door', 'yard'])
  assert.deepEqual(calls, [{ url: '/api/recordings/plans/batch', method: 'POST', body: { ...plan, tokens: ['door', 'yard'] } }])
})
