import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

/** 创建与真实业务数据隔离的项目副本。 */
function projectFixture(context) {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'webrtsp-clean-'));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const project = join(folder, 'project');
  mkdirSync(join(project, 'scripts'), { recursive: true });
  for (const file of ['package.json', 'scripts/clean.mjs']) {
    copyFileSync(new URL(`../../${file}`, import.meta.url), join(project, file));
  }
  return { folder, project };
}

/** 写入供清理脚本判断的文件。 */
function writeFixture(root, file) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'fixture');
}

function runClean(project) {
  const npm = process.env.npm_execpath;
  const [command, ...args] = npm ? [process.execPath, npm] : ['npm'];
  const result = spawnSync(command, [...args, 'run', 'clean'], {
    cwd: project,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
}

test('清理可重复执行并保留依赖、配置、数据和证书', (context) => {
  const { project } = projectFixture(context);
  const artifacts = [
    'apps/cloud/server/dist/index.js', 'apps/cloud/web/dist/index.html',
    'dist/index.js', 'coverage/lcov.info', 'apps/edge/server/dist/index.js', 'apps/edge/server/coverage/lcov.info',
    'apps/edge/web/dist/index.html', 'apps/edge/web/coverage/lcov.info', 'apps/edge/web/node_modules/.vite/deps/cache',
    'apps/edge/web/node_modules/.vite-temp/config.mjs', 'node_modules/.vite/deps/cache',
    'node_modules/.vite-temp/config.mjs', 'tests/acceptance/__pycache__/fixture.pyc',
  ];
  const persistent = [
    '.env', 'data/webrtsp.sqlite', 'data/recordings/clip.mp4', 'deploy/certs/key.pem',
    'node_modules/dependency/package.json', 'apps/edge/web/node_modules/dependency/package.json',
    'apps/edge/server/src/index.ts', 'apps/edge/web/src/main.tsx', 'docs/API.md', 'docs/superpowers/plans/split.md', 'tests/acceptance/playback.py',
  ];
  for (const file of [...artifacts, ...persistent]) writeFixture(project, file);

  runClean(project);
  runClean(project);

  for (const file of artifacts) assert.equal(existsSync(join(project, file)), false, file);
  for (const file of persistent) assert.equal(existsSync(join(project, file)), true, file);
});

test('清理保留符号链接指向的外部文件', (context) => {
  const { folder, project } = projectFixture(context);
  writeFixture(folder, 'external/.vite/cache');
  symlinkSync(join(folder, 'external'), join(project, 'node_modules'), 'junction');
  symlinkSync(join(folder, 'external'), join(project, 'dist'), 'junction');

  runClean(project);

  assert.equal(existsSync(join(folder, 'external/.vite/cache')), true);
  assert.equal(existsSync(join(project, 'node_modules')), true);
  assert.equal(existsSync(join(project, 'dist')), false);
});
