import type { MediaLabels, PlaybackFailure, Signal } from './protocol.ts';

interface Connection {
  pc: RTCPeerConnection;
  fail: (failure: PlaybackFailure) => void;
  active: boolean;
}

const signalFailure = { message: 'WebRTC signaling failed.', retry: true };

/** 接收音视频轨道，短暂断连时保留五秒恢复时间。 */
function watchMedia(connection: Connection, video: HTMLVideoElement, media: (labels: MediaLabels) => void) {
  const { pc, fail } = connection;
  const stream = new MediaStream();
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;

  // 两条轨道共用一个媒体流，兼容未提供事件流列表的浏览器。
  pc.ontrack = /** 将新媒体轨道添加到当前流。 */ (event) => {
    if (!connection.active) return;
    stream.addTrack(event.track);
    if (video.srcObject !== stream) video.srcObject = stream;
    const codecs = event.receiver.getParameters().codecs;
    const firstCodec = codecs.find(({ mimeType }) => !/rtx|red|fec|telephone-event/i.test(mimeType));
    if (event.track.kind === 'audio') {
      media({ videoCodec: null, audioCodec: firstCodec?.mimeType.split('/')[1]?.toUpperCase() ?? 'Negotiated' });
    } else {
      media({ videoCodec: 'H.264', audioCodec: null });
    }
  };
  pc.onconnectionstatechange = /** 连接状态变化时更新超时控制。 */ () => {
    if (!connection.active) return;
    clearTimeout(disconnectTimer);
    if (pc.connectionState === 'failed') fail({ message: 'Could not establish the WebRTC media connection.', retry: true });
    if (pc.connectionState === 'disconnected') {
      disconnectTimer = setTimeout(() => fail({ message: 'The WebRTC media connection dropped.', retry: true }), 5000);
    }
  };

  return /** 释放媒体轨道，忽略关闭后的连接事件。 */ () => {
    clearTimeout(disconnectTimer);
    stream.getTracks().forEach((track) => track.stop());
  };
}

/** 先发送本地会话描述，再按收集顺序发送候选地址。 */
function sendOffer(connection: Connection, send: (message: Signal) => void) {
  const { pc, fail } = connection;
  const pending: string[] = [];
  let sent = false;

  // setLocalDescription 可能在完成前触发候选事件。
  pc.onicecandidate = /** 缓存或发送有效的本地候选地址。 */ ({ candidate }) => {
    if (!connection.active || !candidate?.candidate) return;
    if (sent) send({ type: 'webrtc/candidate', value: candidate.candidate });
    else pending.push(candidate.candidate);
  };

  /** 生成会话描述，连接已关闭时放弃后续操作。 */
  async function negotiate() {
    const offer = await pc.createOffer();
    if (!connection.active) return;
    await pc.setLocalDescription(offer);
    if (!connection.active) return;
    send({ type: 'webrtc/offer', value: offer.sdp });
    sent = true;
    for (const candidate of pending.splice(0)) send({ type: 'webrtc/candidate', value: candidate });
  }

  void negotiate().catch(/** 忽略已关闭连接的信令失败。 */ () => {
    if (connection.active) fail(signalFailure);
  });
}

/** 仅接收 H.264 视频和音频。浏览器拒绝编码偏好时由调用方关闭连接。 */
function configureTracks(pc: RTCPeerConnection) {
  const available = RTCRtpReceiver.getCapabilities?.('video');
  const h264 = available?.codecs.filter(({ mimeType }) => mimeType.toLowerCase() === 'video/h264');
  if (h264 && !h264.length) throw new Error('H.264 unavailable');
  const videoTrack = pc.addTransceiver('video', { direction: 'recvonly' });
  if (h264?.length) videoTrack.setCodecPreferences?.(h264);
  pc.addTransceiver('audio', { direction: 'recvonly' });
  return videoTrack;
}

/** 接收远端应答和候选地址，处理提前到达的候选。 */
function receiveSignals(connection: Connection, videoTrack: RTCRtpTransceiver) {
  const { pc, fail } = connection;
  const pending: string[] = [];

  /** go2rtc 的候选地址对应捆绑协商中的首个媒体标识。 */
  async function addCandidate(candidate: string) {
    try {
      await pc.addIceCandidate({ candidate, sdpMid: videoTrack.mid ?? '0' });
    } catch {
      // 单个候选不可用时继续尝试其他地址。
    }
  }

  return /** 协商完成后转交缓存的远端候选。 */ async function signal({ type, value }: Signal) {
    if (!connection.active || !value) return;
    if (type === 'webrtc/candidate') {
      if (pc.remoteDescription) await addCandidate(value);
      else pending.push(value);
      return;
    }
    if (type !== 'webrtc/answer') return;
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: value });
      if (!connection.active) return;
      if (videoTrack.currentDirection === 'inactive') {
        fail({ message: 'This stream does not provide H.264 video this browser can play.', retry: false });
        return;
      }
      for (const candidate of pending.splice(0)) await addCandidate(candidate);
    } catch {
      if (connection.active) fail(signalFailure);
    }
  };
}

/** 建立 WebRTC 对等连接并交换信令。 */
export function connectRtc(
  video: HTMLVideoElement,
  send: (message: Signal) => void,
  media: (labels: MediaLabels) => void,
  fail: Connection['fail'],
) {
  if (typeof RTCPeerConnection === 'undefined') {
    fail({ message: 'This browser does not support WebRTC playback.', retry: false });
    return;
  }

  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  const connection = { pc, fail, active: true };
  const stopMedia = watchMedia(connection, video, media);

  /** 先忽略未完成的信令和媒体事件，再释放轨道和对等连接。 */
  function close() {
    connection.active = false;
    stopMedia();
    pc.close();
  }

  let videoTrack: RTCRtpTransceiver;
  try {
    videoTrack = configureTracks(pc);
  } catch {
    close();
    fail({ message: 'This browser does not support H.264 playback over WebRTC.', retry: false });
    return;
  }

  const signal = receiveSignals(connection, videoTrack);
  sendOffer(connection, send);
  return { signal, close };
}
