import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StreamStore } from '../../server/dist/streams/store.js'
import { RecordingRepository } from '../../server/dist/recordings/repository.js'
import { updateSchedule } from '../../server/dist/recordings/scheduler.js'

test('滚动录像开关为启用源创建稳定会话', () => {
  const root = mkdtempSync(join(tmpdir(), 'baidi-rolling-'))
  const db = join(root, 'data.sqlite')
  const streams = new StreamStore(db)
  const repo = new RecordingRepository(db)
  try {
    streams.create({ token: 'camera', name: '门厅', rtspUrl: 'rtsp://camera/live', rollingEnabled: true })
    const now = new Date('2026-12-25T02:00:00.000Z')
    updateSchedule(repo, streams, now)
    const first = repo.list('session')
    assert.deepEqual(first.map(({ kind, token }) => ({ kind, token })), [{ kind: 'rolling', token: 'camera' }])
    updateSchedule(repo, streams, new Date(now.getTime() + 60_000))
    assert.equal(repo.list('session').length, 1)
    assert.equal(repo.list('session')[0].id, first[0].id)
    streams.update(streams.require('camera'), { rollingEnabled: false })
    updateSchedule(repo, streams, new Date(now.getTime() + 120_000))
    assert.equal(repo.list('session').length, 0)
  } finally {
    repo.close()
    streams.close()
    rmSync(root, { recursive: true, force: true })
  }
})
