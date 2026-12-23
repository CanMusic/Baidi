import assert from 'node:assert/strict'
import { test } from 'node:test'
import { api, type PushExports } from '../../../apps/edge/web/src/api.ts'
import { refreshExportDraft } from '../../../apps/edge/web/src/push/exports.ts'

function snapshot(version: string, sources: Record<string, boolean>): PushExports {
  return {
    version,
    items: Object.entries(sources).map(([token, exported]) => ({ token, name: token, enabled: true, exported })),
  }
}

test('按旧基线合并导出草稿，保留其他管理员的修改和新来源', () => {
  const original = refreshExportDraft(snapshot('v1', { add: false, remove: true, remote: true }))
  assert.deepEqual(original.selection, ['remove', 'remote'])
  const previous = { ...original, selection: ['add', 'remote'] }
  const latest = snapshot('v2', { add: false, remove: true, remote: false, new: true })
  const merged = refreshExportDraft(latest, previous)
  assert.equal(merged.snapshot.version, 'v2')
  assert.deepEqual(merged.selection, ['add', 'new'])
  assert.deepEqual(merged.removedEdits, [])
  assert.deepEqual(previous.selection, ['add', 'remote'])
})

test('刷新提示已删除的草稿来源，远端已保存的相同选择仍为已选', () => {
  const original = refreshExportDraft(snapshot('v1', { gone: false, agreed: false }))
  const previous = { ...original, selection: ['gone', 'agreed'] }
  const merged = refreshExportDraft(snapshot('v2', { agreed: true }), previous)
  assert.deepEqual(merged.selection, ['agreed'])
  assert.deepEqual(merged.removedEdits, ['gone'])
  assert.deepEqual(refreshExportDraft(snapshot('v3', { agreed: false }), merged).selection, [])
})

test('管理端保存导出选择时发送读取到的版本', async context => {
  const saved = snapshot('new-version', { east: true })
  const fetch = context.mock.method(globalThis, 'fetch', async (_path: string, _options: RequestInit) => Response.json(saved))
  assert.deepEqual(await api.push.saveExports(['east'], 'read-version'), saved)
  const [path, options] = fetch.mock.calls[0].arguments
  assert.equal(path, '/api/push/exports')
  assert.ok(options)
  assert.equal(options.method, 'PUT')
  assert.deepEqual(JSON.parse(String(options.body)), { sources: ['east'], version: 'read-version' })
})
