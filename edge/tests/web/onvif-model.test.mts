import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connectionDraft, parseScanInput, primaryProfile, saveInput, updateConnection, verifiedDraft, verifyInput, withVerifiedPorts, type Profile } from '../../web/src/streams/onvif/model.ts'

test('扫描请求去除首尾空格并省略留空的服务端口', () => {
  assert.deepEqual(parseScanInput(' 172.16.10.0 ', ' 172.16.254.254 ', ''), { startIp: '172.16.10.0', endIp: '172.16.254.254' })
  const ip = '10.0.0.3'
  const range = { startIp: ip, endIp: ip }
  assert.deepEqual(parseScanInput(ip, ip, ' 65535 '), { ...range, port: 65535 })
  assert.deepEqual(parseScanInput(ip, ip, '', ' 10554 '), { ...range, rtspPort: 10554 })
  assert.deepEqual(parseScanInput(ip, ip, '80', '8554'), { ...range, port: 80, rtspPort: 8554 })
})

test('按 IPv4 数值比较起止地址，拒绝反向范围', () => {
  const startIp = '192.168.0.9'
  const endIp = '192.168.0.100'
  assert.deepEqual(parseScanInput(startIp, endIp, ''), { startIp, endIp })
  assert.throws(() => parseScanInput(endIp, startIp, ''), /start IPv4 address must come before or match/)
})

test('拒绝格式无效或端口越界的扫描', () => {
  const ip = '192.168.1.4'
  for (const invalid of ['', '192.168.1.256', '192.168.1.0/24', '192.168.1.04', '192.168.1', '::1']) {
    assert.throws(() => parseScanInput(invalid, ip, ''), /valid start IPv4 address/)
    assert.throws(() => parseScanInput(ip, invalid, ''), /valid end IPv4 address/)
  }
  for (const port of ['0', '65536', '1.5', '1e3']) {
    assert.throws(() => parseScanInput(ip, ip, port), /Web port/)
    assert.throws(() => parseScanInput(ip, ip, '', port), /RTSP port/)
  }
})

const device = { id: 'device', host: '10.0.0.3', port: null, name: null, status: 'not-detected' as const, rtspPorts: [554, 10554], verifiedRtspPorts: [] }
const snapshot = {
  verificationId: 'first', name: '门厅', token: 'lobby', previewJpeg: 'aW1hZ2U=',
  rtspAddress: 'rtsp://10.0.0.3/live', verifiedRtspPorts: [554],
}

const profile = (id: string, name: string | null, width: number | null, height: number | null): Profile =>
  ({ id, name, width, height, encoding: 'H264', addedToken: null })

test('优先选中设备明确命名的主码流，保留已添加状态', () => {
  const main = { ...profile('one', 'MediaProfile_Channel1_MainStream', 1280, 720), addedToken: 'saved' }
  assert.equal(primaryProfile([profile('two', 'subStream', 1920, 1080), main]), main)
  assert.equal(primaryProfile([profile('one', '主码流', null, null)])?.id, 'one')
})

test('未明确命名时按分辨率选取主码流，分辨率相同时沿用设备顺序', () => {
  const low = profile('one', 'Profile1', 640, 360)
  const high = profile('two', null, 1920, 1080)
  assert.equal(primaryProfile([low, high, { ...high, id: 'three' }]), high)
  assert.equal(primaryProfile([]), undefined)
})

test('迟到的扫描响应保留实际取帧端口，且不混入其他设备的端口', () => {
  const first = { ...device, rtspPorts: [], verifiedRtspPorts: [8554] }
  const other = { ...device, id: 'other', host: '10.0.0.4' }
  const scan = { id: 'scan', status: 'completed' as const, completed: 2, total: 2, currentHost: null, devices: [first, other] }
  const presented = withVerifiedPorts(scan, new Map([[device.id, [554, 8554]], ['missing', [80]]]))
  assert.deepEqual(presented.devices[0].verifiedRtspPorts, [554, 8554])
  assert.deepEqual(presented.devices[0].rtspPorts, [])
  assert.equal(presented.devices[1], other)
  assert.deepEqual(first.verifiedRtspPorts, [8554])
})

test('选择码流后默认使用 TCP、启用和按需拉流，视频通过验证后才可保存', () => {
  const draft = connectionDraft()
  assert.equal(saveInput(draft), undefined)
  assert.deepEqual(verifyInput(device, 'main', draft.connection), { deviceId: 'device', profileId: 'main', transport: 'tcp' })
  assert.deepEqual(saveInput(verifiedDraft(draft, snapshot)), {
    verificationId: 'first', name: '门厅', token: 'lobby', enabled: true, pullMode: 'on-demand',
  })
})

test('传输或 RTSP 凭据变更后须重新验证，同时保留已编辑的名称和 Token', () => {
  const verified = verifiedDraft(connectionDraft(), snapshot)
  const edited = { ...verified, name: ' 前门 ', token: ' gate ', enabled: false, pullMode: 'always' as const }
  assert.equal(saveInput(edited)?.verificationId, 'first')
  assert.equal(edited.verification?.previewJpeg, 'aW1hZ2U=')
  const udp = updateConnection(edited, { transport: 'udp' })
  assert.equal(saveInput(udp), undefined)
  assert.equal(udp.verification, undefined)
  const reverified = verifiedDraft(udp, { ...snapshot, verificationId: 'second' })
  assert.deepEqual(saveInput(reverified), { verificationId: 'second', name: '前门', token: 'gate', enabled: false, pullMode: 'always' })

  const separate = updateConnection(reverified, { useSeparateCredentials: true, username: 'rtsp', password: ' a b ' })
  assert.equal(saveInput(separate), undefined)
  assert.deepEqual(verifyInput(device, 'main', separate.connection), {
    deviceId: 'device', profileId: 'main', transport: 'udp', rtspCredentials: { username: 'rtsp', password: ' a b ' },
  })
  const reused = updateConnection(separate, { useSeparateCredentials: false })
  assert.equal(reused.connection.password, '')
  assert.equal(verifyInput(device, 'main', reused.connection).rtspCredentials, undefined)
})

test('直接连接只提交所选设备已探测端口的 RTSP 地址和显式提供的凭据', () => {
  const draft = connectionDraft('rtsp://10.0.0.3:10554/live?channel=1')
  assert.deepEqual(verifyInput(device, undefined, draft.connection), {
    deviceId: 'device', rtspUrl: 'rtsp://10.0.0.3:10554/live?channel=1', transport: 'tcp',
  })
  const credentials = updateConnection(draft, { useSeparateCredentials: true, username: ' camera ', password: ' secret ' })
  assert.deepEqual(verifyInput(device, undefined, credentials.connection), {
    deviceId: 'device', rtspUrl: 'rtsp://10.0.0.3:10554/live?channel=1', transport: 'tcp',
    rtspCredentials: { username: 'camera', password: ' secret ' },
  })
  assert.deepEqual(verifyInput(device, undefined, connectionDraft('rtsp://10.0.0.3/live').connection), {
    deviceId: 'device', rtspUrl: 'rtsp://10.0.0.3/live', transport: 'tcp',
  })
  for (const rtspUrl of ['https://10.0.0.3/live', 'rtsp://10.0.0.4/live', 'rtsp://10.0.0.3:8554/live', 'rtsp://user:pass@10.0.0.3/live']) {
    assert.throws(() => verifyInput(device, undefined, connectionDraft(rtspUrl).connection), /RTSP/)
  }
})

test('更改直接连接地址后立即移除验证标识、截图和验证地址', () => {
  const verified = verifiedDraft(connectionDraft(snapshot.rtspAddress), snapshot)
  assert.equal(verified.verification?.rtspAddress, snapshot.rtspAddress)
  const updated = updateConnection(verified, { rtspUrl: 'rtsp://10.0.0.3/next' })
  assert.equal(updated.verification, undefined)
  assert.equal(saveInput(updated), undefined)
  assert.equal(updated.name, '门厅')
})
