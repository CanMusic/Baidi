import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { appendRuntimeSample, type Sample } from '../../../apps/edge/web/src/system/trends.ts'
import type { RuntimeStatus } from '../../../apps/edge/web/src/api.ts'

function runtime(sampledAt: number | null, rate: number | null = 0): RuntimeStatus {
  return {
    sampledAt, cpuPercent: 0, memoryBytes: 100,
    network: { uploadMbps: rate, downloadMbps: rate },
  }
}

test('保留零速率、区分不可用，并忽略重复快照', () => {
  const first = appendRuntimeSample([], runtime(1000))
  assert.deepEqual(first[0], { at: 1000, cpu: 0, memory: 100, upload: 0, download: 0 })
  assert.equal(appendRuntimeSample(first, runtime(1000, 10)), first)
  assert.equal(appendRuntimeSample(first, null), first)
  assert.equal(appendRuntimeSample(first, runtime(null)), first)
  assert.equal(appendRuntimeSample(first, runtime(4000, null))[1]?.upload, null)
  assert.equal(appendRuntimeSample(first, { ...runtime(4000), network: null })[1]?.download, null)
})

test('趋势只保留近期 30 点并在采样中断时留下缺口', () => {
  let samples: Sample[] = []
  for (let index = 1; index <= 40; index++) samples = appendRuntimeSample(samples, runtime(index * 3000))
  assert.equal(samples.length, 30)
  assert.equal(samples[0]?.at, 33000)
  samples = appendRuntimeSample(samples, runtime(135000))
  assert.equal(samples.at(-2)?.upload, null)
  assert.equal(samples.at(-1)?.upload, 0)
  assert.ok(samples.every(point => point.at >= 45000))
})

test('管理进程趋势保留以字节计的内存和超过单核满载的 CPU 值', () => {
  const reading = {
    sampledAt: 1000, cpuPercent: 135.5, memoryBytes: 120 * 1024 ** 2,
    network: { uploadMbps: 0, downloadMbps: 2.5 },
  }
  assert.deepEqual(appendRuntimeSample([], reading)[0], {
    at: 1000, cpu: 135.5, memory: 120 * 1024 ** 2, upload: 0, download: 2.5,
  })
})
