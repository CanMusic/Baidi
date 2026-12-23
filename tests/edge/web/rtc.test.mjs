import assert from 'node:assert/strict';
import test from 'node:test';
import { connectRtc } from '../../../apps/edge/web/src/player/rtc.ts';

class FakePeer {
  static instance;
  static broken = false;
  mids = [];
  candidates = [];
  remoteDescription = null;
  closed = false;

  constructor() { FakePeer.instance = this; }

  addTransceiver(kind) {
    const mid = String(this.mids.length);
    this.mids.push(kind);
    return {
      mid,
      currentDirection: 'recvonly',
      setCodecPreferences() {
        if (FakePeer.broken) throw new Error('preference unavailable');
      },
    };
  }

  async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
  async setLocalDescription() { this.onicecandidate({ candidate: { candidate: 'local-candidate' } }); }
  async setRemoteDescription(sdp) { this.remoteDescription = sdp; }
  async addIceCandidate(candidate) { this.candidates.push(candidate); }
  close() { this.closed = true; }
}

function fixture(context) {
  const globals = {
    MediaStream: class { getTracks() { return []; } },
    RTCPeerConnection: FakePeer,
    RTCRtpReceiver: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264' }] }) },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    context.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  const sent = [];
  const errors = [];
  const create = () => connectRtc({}, (message) => sent.push(message), () => {}, (error) => errors.push(error));
  context.after(() => { FakePeer.broken = false; });
  return { sent, errors, create };
}

test('WebRTC 按顺序发送 offer 和本地候选，缓存应答前的远端候选', async (context) => {
  const { create, sent, errors } = fixture(context);
  const rtc = create();
  const peer = FakePeer.instance;
  await rtc.signal({ type: 'webrtc/candidate', value: 'remote-candidate' });
  assert.deepEqual(peer.candidates, []);
  await rtc.signal({ type: 'webrtc/answer', value: 'v=0' });
  assert.deepEqual(sent, [
    { type: 'webrtc/offer', value: 'v=0' },
    { type: 'webrtc/candidate', value: 'local-candidate' },
  ]);
  assert.deepEqual(peer.candidates, [{ candidate: 'remote-candidate', sdpMid: '0' }]);
  assert.deepEqual(errors, []);
  rtc.close();
  assert.equal(peer.closed, true);
});

test('浏览器拒绝 H.264 偏好时立即释放已创建的 WebRTC 对象', (context) => {
  const { create, errors } = fixture(context);
  FakePeer.broken = true;
  assert.doesNotThrow(() => create());
  assert.equal(FakePeer.instance.closed, true);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].retry, false);
});
