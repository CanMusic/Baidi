import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { digestToken } from '../auth/crypto.js';
import { ApiError } from '../core/http.js';
import { openDatabase } from '../core/database.js';

export type Source = {
  id: string; name: string; live?: boolean; enabled?: boolean; playback?: boolean;
  playbackVersion?: string; camera?: string; media?: string;
};
type Node = { id: string; name: string; enabled: boolean };

export class NodeStore {
  private readonly db;

  /** 打开节点表，持久化节点凭据摘要和最后一次发布的视频源清单。 */
  constructor(path: string) {
    this.db = openDatabase(path, /** 初始化节点凭据和已发布清单。 */ db => db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS push_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        tokenHash TEXT NOT NULL UNIQUE,
        sources TEXT NOT NULL DEFAULT '[]'
      );
    `));
  }

  /** 查询已登记的推流节点。 */
  nodes() {
    return this.db.prepare('SELECT id, name, enabled FROM push_nodes ORDER BY name, id').all().map(/** 提取可向管理端展示的节点信息。 */ row => ({
      id: String(row.id), name: String(row.name), enabled: Boolean(row.enabled),
    }));
  }

  /** 读取各节点上次保存的视频源清单。 */
  manifests() {
    return this.db.prepare('SELECT id, sources FROM push_nodes').all()
      .map(row => ({ nodeId: String(row.id), sources: JSON.parse(String(row.sources)) as Source[] }));
  }

  /** 保存节点最近一次上报的视频源清单。 */
  publish(nodeId: string, sources: Source[]) {
    this.db.prepare('UPDATE push_nodes SET sources = ? WHERE id = ?').run(JSON.stringify(sources), nodeId);
  }

  /** 获取已登记的推流节点。 */
  private require(id: string): Node {
    const node = this.nodes().find(node => node.id === id);
    if (!node) throw new ApiError(404, 'NODE_NOT_FOUND', '节点不存在');
    return node;
  }

  /** 创建推流节点记录。 */
  create(input: Record<string, unknown>) {
    const node = { id: randomUUID(), name: nameOf(input.name), enabled: true };
    const token = randomBytes(32).toString('hex');
    this.db.prepare('INSERT INTO push_nodes (id, name, tokenHash) VALUES (?, ?, ?)')
      .run(node.id, node.name, digestToken(token));
    return { node, token };
  }

  /** 更新指定推流节点的字段。 */
  update(id: string, input: Record<string, unknown>) {
    const previous = this.require(id);
    const name = input.name === undefined ? previous.name : nameOf(input.name);
    const enabled = input.enabled === undefined ? previous.enabled : input.enabled;
    if (typeof enabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', '节点状态无效');
    this.db.prepare('UPDATE push_nodes SET name = ?, enabled = ? WHERE id = ?').run(name, Number(enabled), id);
    return { id, name, enabled };
  }

  /** 轮换凭据并返回本次签发的新密钥。 */
  rotate(id: string) {
    const node = this.require(id);
    const token = randomBytes(32).toString('hex');
    this.db.prepare('UPDATE push_nodes SET tokenHash = ? WHERE id = ?').run(digestToken(token), id);
    return { node, token };
  }

  /** 核对节点密钥并排除已停用的节点。 */
  authenticate(id: string, token: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) return false;
    const row = this.db.prepare('SELECT tokenHash FROM push_nodes WHERE id = ? AND enabled = 1').get(id);
    return row && timingSafeEqual(Buffer.from(String(row.tokenHash)), Buffer.from(digestToken(token)));
  }

  /** 移除指定推流节点记录。 */
  remove(id: string) {
    this.require(id);
    this.db.prepare('DELETE FROM push_nodes WHERE id = ?').run(id);
  }

  /** 释放推流节点模块持有的资源。 */
  close() {
    this.db.close();
  }
}

/** 校验并裁剪提交的名称。 */
function nameOf(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 100) throw new ApiError(400, 'INVALID_INPUT', '节点名称须为 1 至 100 个字符');
  return name;
}
