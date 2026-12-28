import { diagnostic, service } from './core/logger.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { DiagnosticFailure, failureDetails } from './core/diagnostics.js';

process.umask(0o077);
// 开发时两端可以在同一台主机运行，生产容器仍使用统一的内部端口。
const development = process.argv.includes('--dev');
const port = development ? 18181 : 8080;

/** 将逗号分隔的环境变量转换为非空配置项。 */
function listEnv(key: string) {
  return process.env[key]?.split(',').map(value => value.trim()).filter(Boolean);
}

/** 读取管理端证书和私钥，未配置时使用普通 HTTP。 */
function managementTls(directory: string) {
  const cert = join(directory, 'fullchain.pem');
  const key = join(directory, 'privkey.pem');
  if (!existsSync(cert) && !existsSync(key)) return undefined;
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

let startupStage = 'environment';

/** 从运行环境读取配置，保留失败阶段以便区分密钥、版本和证书问题。 */
function readSettings() {
  const authSecret = process.env.AUTH_ENCRYPTION_KEY;
  if (!authSecret || !/^[\da-f]{64}$/i.test(authSecret)) throw new DiagnosticFailure('configuration', 'INVALID_AUTH_ENCRYPTION_KEY');
  const inContainer = process.argv.includes('--container');
  const basePath = process.env.WEBRTSP_BASE_PATH ?? '';
  const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
  startupStage = 'application_version';
  const { version: appVersion } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  startupStage = 'management_tls';
  const tls = managementTls(inContainer ? '/run/webrtsp/tls/certs' : 'deploy/certs');
  return {
    databasePath: inContainer ? '/data/webrtsp.sqlite' : 'data/webrtsp.db',
    appVersion,
    containerNetworkCountersPath: inContainer ? '/proc/self/net/dev' : undefined,
    recordings: { directory: inContainer ? '/recordings' : 'data/recordings' },
    go2rtcUrl: 'http://127.0.0.1:1984',
    parallelRtspProbes: inContainer,
    rtspDistribution: inContainer,
    mediaDirectory: inContainer ? '/media' : 'data/media',
    publicUrl: process.env.PUBLIC_URL,
    basePath,
    webDist: inContainer || existsSync(webDist) ? webDist : undefined,
    tls,
    authSecret: Buffer.from(authSecret, 'hex'),
    logger: true,
    deviceNetworks: listEnv('DEVICE_NETWORKS'),
    trustedProxies: listEnv('TRUSTED_PROXIES'),
  };
}

/** 启动管理服务。仅在监听成功后接管进程退出信号。 */
async function main() {
  const settings = readSettings();
  startupStage = 'application_initialization';
  const app = await buildApp(settings);
  startupStage = 'application_ready';
  try {
    await app.ready();
    startupStage = 'http_listen';
    await app.listen({ host: development ? '127.0.0.1' : '0.0.0.0', port, /** 生成监听地址的中文说明。 */ listenTextResolver: address => 'Listening on ' + address });
  } catch (error) {
    await app.close().catch(/** 保留启动失败时的清理诊断。 */ closeError => {
      app.log.error({ operation: 'startup.close', ...failureDetails(closeError) }, 'Could not release all resources after startup failed');
    });
    throw error;
  }
  app.log.info({ event: 'system.ready', version: settings.appVersion, port }, 'Management server is ready');
  /** 关闭监听并等待媒体与数据库资源释放。 */
  const shutdown = async () => {
    app.log.info({ event: 'system.stopping' }, 'Management server is shutting down');
    try {
      await app.close();
    } catch (error) {
      app.log.error({ operation: 'shutdown.close', ...failureDetails(error) }, 'Could not release all resources during shutdown');
      process.exitCode = 1;
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch(/** 输出脱敏的失败阶段并设置退出码。 */ error => {
  process.stderr.write(JSON.stringify({ time: Date.now(), service, level: 'fatal', module: 'startup', exception: diagnostic(error), event: 'startup.failed', stage: startupStage, ...failureDetails(error),
    message: 'Management server failed to start. Check the environment variables, certificates, database directory, and HTTP port.' }) + '\n');
  process.exitCode = 1;
});
