import { readFile } from 'node:fs/promises';
import type { FastifyBaseLogger } from 'fastify';

interface NetworkRate {
  uploadMbps: number | null;
  downloadMbps: number | null;
}

interface RuntimeStatus {
  sampledAt: number | null;
  cpuPercent: number | null;
  memoryBytes: number;
  network: NetworkRate | null;
}

type NetworkCounters = Map<string, { rx: bigint; tx: bigint }>;
const unavailableRate = { uploadMbps: null, downloadMbps: null };

export class RuntimeMonitor {
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private previousCpu?: { at: number; total: number };
  private previousNetwork: { at: number; counters: NetworkCounters } | null = null;
  private networkReadable?: boolean;
  private current: RuntimeStatus = {
    sampledAt: null, cpuPercent: null, memoryBytes: process.memoryUsage.rss(), network: null,
  };

  /** 设置运行指标的采集来源。 */
  constructor(private readonly networkPath?: string, private readonly logger?: FastifyBaseLogger) {}

  /** 读取最近的有效采样。 */
  get status() { return this.current; }

  /** 采集初始值并安排周期采样。 */
  async start() {
    await this.sample();
    this.timer = setInterval(/** 避免并发采样导致计数重复。 */ () => {
      if (this.pending) return;
      this.pending = this.sample().catch(/** 报告指标采集失败。 */ () => {
        this.logger?.warn({ event: 'system.metrics.failed' }, 'Could not collect runtime metrics');
      }).finally(() => { this.pending = undefined; });
    }, 3000);
    this.timer.unref();
  }

  /** 停止采样并等待当前读取完成。 */
  stop() {
    clearInterval(this.timer);
    return this.pending;
  }

  /** 采集当前进程和网络的运行指标。 */
  async sample(at = performance.now(), cpu = process.cpuUsage()) {
    const total = cpu.user + cpu.system;
    const previous = this.previousCpu;
    this.previousCpu = { at, total };
    const cpuPercent = previous && at > previous.at && total >= previous.total
      ? Math.round((total - previous.total) / (at - previous.at)) / 10
      : null;

    this.current = {
      sampledAt: Date.now(), cpuPercent, memoryBytes: process.memoryUsage.rss(),
      network: this.networkPath ? await this.sampleNetwork(this.networkPath, at) : null,
    };
  }

  /** 根据两次采样的字节差计算网络速率。 */
  private async sampleNetwork(path: string, at: number): Promise<NetworkRate> {
    const counters = networkCounters(await readFile(path, 'utf8').catch(() => ''));
    const previous = this.previousNetwork;
    this.previousNetwork = counters ? { at, counters } : null;
    if (Boolean(counters) !== this.networkReadable) {
      if (!counters) this.logger?.warn({ event: 'system.network.failed' }, 'Could not read counters for non-loopback network interfaces in the container');
      else if (this.networkReadable === false) this.logger?.info({ event: 'system.network.recovered' }, 'Container network metrics recovered');
      this.networkReadable = Boolean(counters);
    }
    if (!previous || !counters || at <= previous.at || counters.size !== previous.counters.size) return unavailableRate;

    let rx = 0n;
    let tx = 0n;
    for (const [name, current] of counters) {
      const before = previous.counters.get(name);
      // 网卡集合变化或计数器重置后重新建立采样基准。
      if (!before || current.rx < before.rx || current.tx < before.tx) return unavailableRate;
      rx += current.rx - before.rx;
      tx += current.tx - before.tx;
    }
    const factor = 8 / ((at - previous.at) * 1000);
    return { uploadMbps: Number(tx) * factor, downloadMbps: Number(rx) * factor };
  }
}

/** 汇总容器中非回环网卡的流量计数。 */
function networkCounters(text: string): NetworkCounters | null {
  const counters: NetworkCounters = new Map();
  for (const line of text.split('\n')) {
    const separator = line.lastIndexOf(':');
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim();
    if (name === 'lo') continue;
    const fields = line.slice(separator + 1).trim().split(/\s+/);
    const [rx, tx] = [fields[0], fields[8]];
    if (!name || !rx || !tx || !/^\d+$/.test(rx) || !/^\d+$/.test(tx) || counters.has(name)) return null;
    counters.set(name, { rx: BigInt(rx), tx: BigInt(tx) });
  }
  return counters.size ? counters : null;
}
