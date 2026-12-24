import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('./web/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(require.resolve('vite')));

// 后端和 Vite 共用退出流程，避免关闭开发终端后留下监听端口。
const web = await createServer({ root: 'web', server: {
  host: '127.0.0.1', port: 5174,
  proxy: { '/api': { target: 'http://127.0.0.1:18182', ws: true } },
} });
const api = spawn(process.execPath, ['server/dist/index.js', '--dev'], {
  stdio: 'inherit',
  env: { ...process.env, BAIDI_MODE: 'local', PUBLIC_URL: '', WEBRTSP_BASE_PATH: '' },
});
/** 停止两个服务，保留后端退出状态。 */
async function stop(code) {
  api.kill();
  await web.close();
  process.exitCode = code ?? 0;
}
api.once('exit', stop);
process.once('SIGINT', () => api.kill());
process.once('SIGTERM', () => api.kill());
try {
  await web.listen();
  web.printUrls();
} catch (error) {
  await stop(1);
  throw error;
}
