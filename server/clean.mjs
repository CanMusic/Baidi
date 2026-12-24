import { realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// 不跟随指向工作区外的目录链接，避免删除无关文件。
const root = await realpath(new URL('.', import.meta.url));
for (const entry of ['dist', 'coverage', 'server/dist', 'web/dist', 'server/coverage', 'web/coverage',
  'web/node_modules/.vite', 'web/node_modules/.vite-temp', 'node_modules/.vite', 'node_modules/.vite-temp', 'tests/acceptance/__pycache__', 'tests/acceptance/integration/__pycache__']) {
  const target = join(root, entry);
  const parent = dirname(target);
  try {
    if (await realpath(parent) === parent) await rm(target, { recursive: true, force: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
