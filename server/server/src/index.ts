import { existsSync, readFileSync } from 'node:fs';
import { diagnostic, service } from './core/logger.js';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { buildApp } from './app.js';
import { TotpSecretError } from './auth/auth.js';

process.umask(0o077);
// 开发时两端可以在同一台主机运行，生产容器仍使用统一的内部端口。
const development = process.argv.includes('--dev');
const port = development ? 18182 : 8080;
/** 校验实例配置、准备数据库目录并启动服务。 */
async function start() {
  const mode = process.env.BAIDI_MODE ?? 'server';
  if (mode !== 'server' && mode !== 'local') throw new Error('BAIDI_MODE 无效');
  if (mode === 'local' && (!development || process.argv.includes('--container'))) throw new Error('本地模式仅支持开发启动');
  const inContainer = process.argv.includes('--container');
  const data = inContainer ? '/data' : 'data/server';
  await mkdir(data, { recursive:true });
  const webDist = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  const app = await buildApp({
    auth: mode === 'local' ? { mode } : {
      mode, stateFile: join(data, '.baidi-auth.json'),
      secretFile: inContainer ? '/home/node/.config/totp/secret' : undefined,
    },
    databasePath: join(data, 'server.sqlite'),
    legacyDatabasePath: inContainer ? undefined : 'data/cloud/cloud.sqlite',
    publicUrl:process.env.PUBLIC_URL, basePath:process.env.WEBRTSP_BASE_PATH,
    webDist: inContainer || existsSync(webDist) ? webDist : undefined, logger: true,
  });
  /** 释放管理端模块持有的资源。 */
  const close = async () => {
    app.log.info({ event: 'system.stopping' }, '管理服务正在停止');
    try {
      await app.close();
    } catch (error) {
      app.log.error({ event: 'system.shutdown.failed', exception: diagnostic(error) }, '服务关闭失败');
      process.exitCode = 1;
    }
  };
  process.once('SIGTERM',close);
  process.once('SIGINT',close);
  try {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    await app.listen({ host: development ? '127.0.0.1' : '0.0.0.0', port, /** 生成监听地址的中文说明。 */ listenTextResolver: address => '监听地址 ' + address });
    app.log.info({ event: 'system.ready', version, port }, '管理服务已就绪');
  } catch (error) {
    await close();
    throw error;
  }
}

start().catch(/** 输出脱敏启动失败信息并设置退出码。 */ error => {
  const message = error instanceof TotpSecretError
    ? `Server 启动失败，${error.message}`
    : 'Server 启动失败，请检查运行模式、数据库和端口';
  console.error(JSON.stringify({ time: Date.now(), service, module: 'startup', event: 'startup.failed',
    level: 'fatal', message, exception: diagnostic(error) }));
  process.exitCode=1;
});
