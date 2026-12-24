import { startHeartbeat } from '../core/heartbeat.js';
import type { FastifyBaseLogger } from 'fastify';
import { Faults } from '../core/logger.js';
import { WebSocket, type RawData } from 'ws';

export type PlaybackMode = 'rtc' | 'mse';
type StopPlayback = (code: number, reason: string) => void;
const offerType = { mse: 'mse', rtc: 'webrtc/offer' };
const maxBufferedBytes = 8 * 1024 * 1024;

export class Playback {
  private readonly sessions = new Map<string, Set<StopPlayback>>();
  private readonly faults = new Faults();

  /** 绑定播放异常的日志输出。 */
  constructor(private readonly logger: FastifyBaseLogger) {}

  /** 同一源的多名观众共享告警窗口，协议不同的故障分别计数。 */
  private interrupted(token: string, mode: PlaybackMode, code: string) {
    const report = this.faults.fail(mode + ':' + token, code);
    if (report) this.logger.warn({ event: 'playback.interrupted', sourceId: token, mode, code, ...report }, 'Playback connection dropped unexpectedly');
  }

  /** 只有引擎确认媒体格式或返回应答时才认为协商恢复。 */
  private negotiated(token: string, mode: PlaybackMode) {
    const restored = this.faults.recover(mode + ':' + token);
    if (restored) this.logger.info({ event: 'playback.recovered', sourceId: token, mode, ...restored }, 'Playback negotiation recovered');
  }

  /** 在播放器和媒体引擎之间转发当前模式允许的消息。 */
  attach(token: string, mode: PlaybackMode, client: WebSocket, url: URL | Promise<URL>) {
    let upstream: WebSocket | undefined;
    const pending: string[] = [];
    let closed = false;
    const heartbeat = startHeartbeat(client, 20_000);
    const peers = this.sessions.get(token) ?? new Set<StopPlayback>();

    /** 只清理一次上游连接和客户端占用。 */
    const stop = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      if (code === 1011 || code === 1013) {
        this.interrupted(token, mode, code === 1013 ? 'CLIENT_TOO_SLOW' : 'CONNECTION_CLOSED');
      }
      clearInterval(heartbeat);
      upstream?.terminate();
      peers.delete(stop);
      if (!peers.size) this.sessions.delete(token);
      if (client.readyState === WebSocket.OPEN) client.close(code, reason);
    };

    peers.add(stop);
    this.sessions.set(token, peers);

    /** 上游连接断开时结束当前播放。 */
    const disconnected = () => stop(1011, 'Engine connection closed');
    bindClient(client, mode, stop, /** 上游握手期间暂存信令，限制单个连接的排队数量。 */ text => {
      if (closed) return;
      if (pending.length >= 64) return stop(1008, 'Invalid playback message');
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(text);
      else pending.push(text);
    });

    /** 建立当前会话的连接。 */
    const connect = (address: URL) => {
      if (closed) return;
      const connection = new WebSocket(address, {
        handshakeTimeout: 4000, maxPayload: maxBufferedBytes, perMessageDeflate: false,
      });
      upstream = connection;
      connection.on('error', disconnected);
      connection.on('close', disconnected);
      connection.on('open', /** 连接建立后发出积压的消息。 */ () => {
        for (const message of pending.splice(0)) connection.send(message);
      });
      connection.on('message', /** 慢客户端达到缓冲上限时只断开本次播放。 */ (data, binary) => {
        if (closed || client.readyState !== WebSocket.OPEN) return;
        if (client.bufferedAmount > maxBufferedBytes) return stop(1013, 'Playback client is too slow');
        if (!binary) this.forwardSignal(token, mode, client, data);
        else if (mode === 'mse') client.send(data, { binary: true });
      });
    };
    if (url instanceof URL) connect(url);
    else void url.then(connect).catch(disconnected);
    return stop;
  }

  /** 仅转发当前协议允许的引擎信令。错误原文可能包含设备地址和密码。 */
  private forwardSignal(token: string, mode: PlaybackMode, client: WebSocket, data: RawData) {
    const message = parseMessage(data);
    if (!message) return;
    if (message.type === 'error') {
      const unsupported = message.value.startsWith(offerType[mode] + ': streams: codecs not matched:');
      this.interrupted(token, mode, unsupported ? 'UNSUPPORTED_CODEC' : 'MEDIA_UNAVAILABLE');
      const value = unsupported ? 'UNSUPPORTED_CODEC' : 'No compatible media is available, or the RTSP stream is temporarily unavailable.';
      client.send(JSON.stringify({ type: 'error', value }));
      return;
    }

    const answer = mode === 'rtc' ? 'webrtc/answer' : 'mse';
    if (message.type === answer) this.negotiated(token, mode);
    else if (mode !== 'rtc' || message.type !== 'webrtc/candidate') return;
    client.send(JSON.stringify(message));
  }

  /** 关闭指定视频源的全部播放连接。 */
  closeStream(token: string) {
    this.faults.recover('mse:' + token);
    this.faults.recover('rtc:' + token);
    for (const stop of this.sessions.get(token) ?? []) stop(4001, 'Stream configuration changed');
  }

  /** 释放视频源模块持有的资源。 */
  close() {
    for (const peers of this.sessions.values()) {
      for (const stop of peers) stop(1001, 'Management service stopped');
    }
  }
}

/** 同一连接只允许发起一次协商，WebRTC 还允许发送候选地址。 */
function bindClient(client: WebSocket, mode: PlaybackMode, stop: StopPlayback, send: (text: string) => void) {
  let started = false;
  client.on('close', () => stop(1000, 'Client disconnected'));
  client.on('error', () => stop(1011, 'Client connection failed'));
  client.on('message', /** 拒绝二进制、重复协商和跨协议消息。 */ (data, binary) => {
    const message = binary ? undefined : parseMessage(data);
    if (!message) return stop(1008, 'Invalid playback message');
    if (message.type === offerType[mode] && !started && message.value) {
      started = true;
    } else if (mode !== 'rtc' || message.type !== 'webrtc/candidate') {
      return stop(1008, 'Invalid playback message');
    }
    send(JSON.stringify(message));
  });
}

/** 解析并校验播放器信令。 */
function parseMessage(data: RawData): { type: string; value: string } | undefined {
  try {
    const value = JSON.parse(data.toString()) as { type?: unknown; value?: unknown };
    if (typeof value.type === 'string' && typeof value.value === 'string') {
      return { type: value.type, value: value.value };
    }
  } catch {
    // 拒绝无效控制帧，避免输出帧内容。
  }
  return undefined;
}
