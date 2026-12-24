import type { FastifyBaseLogger } from 'fastify';
import { Faults } from '../core/logger.js';
import { type EngineStream, type Media, emptyMedia, readMedia } from './media.js';
import { engineName, type Stream } from './store.js';

type State = 'disabled' | 'idle' | 'pulling' | 'unavailable';
interface Sample {
  signature: string;
  streamingAt: number;
}

export class StreamMonitor {
  private readonly faults = new Faults();
  private snapshot = new Map<string, EngineStream | undefined>();
  private monitored = new Set<string>();
  private latestSample = new Map<string, Sample>();
  private media = new Map<string, Media>();

  /** 只跟踪当前引擎返回的样本和本地视频源的可用状态。 */
  constructor(private readonly logger: FastifyBaseLogger) {}

  /** 引擎断开后清空时效性数据，保留已识别的媒体参数。 */
  reset() {
    this.snapshot.clear();
    this.latestSample.clear();
  }

  /** 保存手动探测得到的媒体参数，供按需视频源在空闲时展示。 */
  remember(key: string, media: Media) {
    this.media.set(key, media);
  }

  /** 先更新采样，再判断状态变化。清理已删除或变更地址的源。 */
  update(found: Map<string, EngineStream | undefined>, enabled: Map<string, Stream>, keys: Set<string>) {
    this.snapshot = found;
    for (const key of this.media.keys()) {
      if (!keys.has(key)) this.media.delete(key);
    }
    this.sampleStreams(enabled);
    this.trackAvailability(enabled);
  }

  /** 仅监控有拉流需求的源。按需播放结束后停止计数，避免把空闲误报为离线。 */
  private trackAvailability(enabled: Map<string, Stream>) {
    const monitored = new Set<string>();
    for (const stream of enabled.values()) {
      const { state } = this.status(stream);
      if (state === 'idle') continue;
      const sourceId = stream.token;
      monitored.add(sourceId);
      if (state === 'unavailable') {
        const report = this.faults.fail('camera:' + sourceId, state);
        if (report) this.logger.warn({ event: 'stream.unavailable', sourceId, ...report }, 'Stream temporarily unavailable');
      } else {
        const restored = this.faults.recover('camera:' + sourceId);
        if (restored) this.logger.info({ event: 'stream.recovered', sourceId, ...restored }, 'Stream recovered');
      }
    }
    for (const id of this.monitored) if (!monitored.has(id)) this.faults.recover('camera:' + id);
    this.monitored = monitored;
  }

  /** 根据采样和拉流模式判断可用性及观看人数。 */
  status(stream: Stream) {
    const key = engineName(stream);
    const found = this.snapshot.get(key);
    const consumers = found?.consumers ?? [];
    const clients = consumers.filter(({ format_name }) => format_name === 'webrtc' || format_name === 'mse/fmp4' || format_name === 'mp4').length;
    const state = this.pullState(stream, found, this.latestSample.get(key));
    return { state, clients: stream.enabled ? clients : 0, ...(this.media.get(key) ?? emptyMedia) };
  }

  /** 按需拉流时忽略探测连接。只有存在拉流需求时才按最近收流时间判断离线。 */
  private pullState(stream: Stream, found: EngineStream | undefined, history: Sample | undefined): State {
    if (!stream.enabled) return 'disabled';
    if (!found) return 'unavailable';
    const requested = stream.pullMode === 'always' || found.consumers?.some(item => item.format_name !== 'probe');
    if (!requested) return 'idle';
    return history && Date.now() - history.streamingAt < 8000 ? 'pulling' : 'unavailable';
  }

  /** 检查引擎是否已就绪且包含目标视频源。 */
  available(stream: Stream) {
    return this.snapshot.get(engineName(stream)) !== undefined;
  }

  /** 对比媒体采样，记录最近一次收到有效数据的时间。 */
  private sampleStreams(enabled: Map<string, Stream>) {
    for (const key of this.latestSample.keys()) {
      if (!enabled.has(key) || !this.snapshot.get(key)) this.latestSample.delete(key);
    }

    for (const key of enabled.keys()) {
      const found = this.snapshot.get(key);
      const producers = found?.producers ?? [];
      const receiving = producers.filter(producer => (producer.bytes_recv ?? 0) > 0);
      if (!receiving.length) this.latestSample.delete(key);
      else {
        const signature = receiving.map(producer => [producer.id, producer.bytes_recv].join(':')).join(',');
        if (this.latestSample.get(key)?.signature !== signature) {
          this.latestSample.set(key, { signature, streamingAt: Date.now() });
        }
      }

      const media = readMedia(found);
      if (media.videoCodec || media.audioCodec) {
        const previous = this.media.get(key);
        this.media.set(key, {
          videoCodec: media.videoCodec ?? previous?.videoCodec ?? null,
          audioCodec: media.audioCodec ?? previous?.audioCodec ?? null,
          width: media.width ?? previous?.width ?? null,
          height: media.height ?? previous?.height ?? null,
        });
      }
    }
  }
}
