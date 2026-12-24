import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('检查拒绝跨端引用和缺失的中文注释，允许简单集合回调和多行注释', t => {
  const root = mkdtempSync(join(tmpdir(), 'webrtsp-quality-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../../scripts/quality.mjs', import.meta.url));
  /** 仅在临时副本中写入故意违规的源码。 */
  const check = () => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
  const app = root;
  mkdirSync(join(app, 'server/src'), { recursive: true });
  writeFileSync(join(app, 'server/package.json'), JSON.stringify({ type: 'module' }));
  mkdirSync(join(app, 'server/node_modules'), { recursive: true });
  symlinkSync(new URL('../../server/node_modules/typescript', import.meta.url), join(app, 'server/node_modules/typescript'), 'junction');
  writeFileSync(join(app, 'server/src/index.ts'), '/** 计算总数。\n' + ' * 用于验证计行。\n'.repeat(350) +
    ' */\nexport const sum = (a: number[]) => a.reduce((s, n) => s + n, 0);');
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  assert.doesNotMatch(valid.stdout, /复核/);
  writeFileSync(join(root, 'server/src/index.ts'),
    "export { sum } from '../../../outside/src/index.js';\nexport function f() {}");
  const invalid = check();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /引用了应用外部/);
  assert.match(invalid.stderr, /缺少中文函数注释/);
});

test('构造函数说明不再使用通用的模块初始化模板', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = globSync('{server,web}/src/**/*.{ts,tsx}', { cwd: root });
  assert.ok(files.length);
  assert.deepEqual(files.filter(file => /初始化\S+模块的依赖和运行状态/.test(readFileSync(join(root, file), 'utf8'))), []);
});

test('两端内部类型、异常和辅助函数不再暴露给其他模块', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const common = {
    'web/src/lib/request.ts': ['AuthenticationRequiredError'],
    'web/src/integrations/page.tsx': ['IntegrationApp'],
  };
  const internal = {
    server: {
      ...common,
      'web/src/player/playback.ts': ['Playback'],
    },
  };
  for (const [side, modules] of Object.entries(internal)) {
    const app = root;
    const ts = createRequire(join(root, 'server/package.json'))('typescript');
    // 从模块符号读取导出，覆盖直接声明和文件末尾的具名导出。
    const program = ts.createProgram(Object.keys(modules).map(file => join(app, file)),
      { noResolve: true, noLib: true, types: [], jsx: ts.JsxEmit.Preserve });
    const checker = program.getTypeChecker();
    for (const [file, names] of Object.entries(modules)) {
      const symbol = checker.getSymbolAtLocation(program.getSourceFile(join(app, file)));
      const exported = checker.getExportsOfModule(symbol).map(item => item.name);
      assert.deepEqual(exported.filter(name => names.includes(name)), [], `${side}/${file}`);
    }
  }
});
