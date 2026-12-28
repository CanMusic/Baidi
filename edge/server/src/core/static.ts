import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply } from 'fastify';

const assetTypes = new Map([
  ['css', 'text/css'],
  ['js', 'text/javascript'],
  ['svg', 'image/svg+xml'],
  ['woff2', 'font/woff2'],
]);

/** 注册静态资源和支持直接打开的页面路径。 */
export async function staticRoutes(app: FastifyInstance, webDist: string, basePath = '') {
  const root = resolve(webDist);
  /** 校验文件名后按资源类型返回文件。 */
  app.get<{ Params: { file: string } }>('/assets/:file', async (request, reply) => {
    if (!/^[\w.-]+$/.test(request.params.file) || request.params.file.startsWith('.')) {
      return reply.code(404).send();
    }
    const extension = request.params.file.split('.').at(-1) ?? '';
    const contentType = assetTypes.get(extension) ?? 'application/octet-stream';
    try {
      return reply.type(contentType).header('Cache-Control', 'public, max-age=31536000, immutable')
        .send(await readFile(join(root, 'assets', request.params.file)));
    } catch {
      return reply.code(404).send();
    }
  });
  const baseHref = basePath + '/';
  /** 读取页面模板并写入部署路径前缀。 */
  async function loadPage(file: string) {
    let html: string;
    try {
      html = await readFile(join(root, file), 'utf8');
    } catch (error) {
      if (file === 'index.html' || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      html = await readFile(join(root, 'index.html'), 'utf8');
    }
    // 深层链接和末尾不含斜杠的页面也要应用部署前缀。
    const page = html.replace('<head>', `<head>\n    <base href="${baseHref}">`);
    return (_request: unknown, reply: FastifyReply) =>
      reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(page);
  }
  const [index, rtc, mse] = await Promise.all([loadPage('index.html'), loadPage('rtc.html'), loadPage('mse.html')]);
  app.get('/', index);
  app.get('/index.html', index);
  app.get('/rtc.html', rtc);
  app.get('/mse.html', mse);
  for (const path of ['/streams', '/video-wall', '/system', '/dashboard', '/settings', '/accounts', '/integrations', '/push', '/login', '/setup', '/recordings', '/recordings/:view', '/play/:token']) {
    app.get(path, index);
  }
}
