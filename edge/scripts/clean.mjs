import { realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const artifacts = [
  'dist',
  'coverage',
  'node_modules/.vite',
  'node_modules/.vite-temp',
  ...['edge', 'server'].flatMap(name => [
    `${name}/node_modules/.vite`, `${name}/node_modules/.vite-temp`,
    `${name}/server/dist`, `${name}/server/coverage`,
    `${name}/web/dist`, `${name}/web/coverage`,
    `${name}/web/node_modules/.vite`, `${name}/web/node_modules/.vite-temp`,
  ]),
  'tests/acceptance/integration/__pycache__',
  'tests/acceptance/__pycache__',
];

for (const artifact of artifacts) {
  const target = join(projectRoot, artifact);
  const parent = dirname(target);
  try {
    // 跳过经符号链接重定向的父目录，防止清理链接目标中的文件。
    if (await realpath(parent) === parent) {
      await rm(target, { recursive: true, force: true });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

console.log('已清理项目构建产物、覆盖率和工具缓存。');
