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
  for (const name of ['edge', 'cloud']) {
    const app = join(root, 'apps', name);
    mkdirSync(join(app, 'server/src'), { recursive: true });
    symlinkSync(new URL('../../apps/' + name + '/node_modules', import.meta.url), join(app, 'node_modules'), 'junction');
    writeFileSync(join(app, 'server/src/index.ts'), '/** 计算总数。\n' + ' * 用于验证计行。\n'.repeat(350) +
      ' */\nexport const sum = (a: number[]) => a.reduce((s, n) => s + n, 0);');
  }
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  assert.doesNotMatch(valid.stdout, /复核/);
  writeFileSync(join(root, 'apps/cloud/server/src/index.ts'),
    "export { sum } from '../../../edge/server/src/index.js';\nexport function f() {}");
  const invalid = check();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /引用了应用外部/);
  assert.match(invalid.stderr, /缺少中文函数注释/);
});

test('构造函数说明不再使用通用的模块初始化模板', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = globSync('apps/{edge,cloud}/{server,web}/src/**/*.{ts,tsx}', { cwd: root });
  assert.ok(files.length);
  assert.deepEqual(files.filter(file => /初始化\S+模块的依赖和运行状态/.test(readFileSync(join(root, file), 'utf8'))), []);
});

test('两端内部类型、异常和辅助函数不再暴露给其他模块', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const common = {
    'server/src/auth/routes.ts': ['AuthRouteOptions'],
    'server/src/auth/store.ts': ['AuthUser', 'AuthSession'],
    'web/src/auth/api.ts': ['AuthRequestError', 'AuthResult'],
    'web/src/lib/request.ts': ['AuthenticationRequiredError'],
    'web/src/integrations/page.tsx': ['IntegrationApp'],
  };
  const internal = {
    edge: {
      ...common,
      'server/src/onvif/camera.ts': ['Endpoint'],
      'server/src/onvif/transport.ts': ['SoapRequest', 'SoapResponse'],
      'server/src/recordings/media.ts': ['FileInspection'],
      'server/src/recordings/repository.ts': ['FileFilters', 'RecordingKind'],
      'server/src/streams/store.ts': ['PullMode'],
      'server/src/settings/store.ts': ['defaults'],
      'web/src/api.ts': ['PushExport'],
      'web/src/streams/model.ts': ['StreamStatus', 'PullState', 'RecordingState'],
      'web/src/recordings/model.ts': ['RecordingView'],
      'web/src/player/playback-session.ts': ['PlaybackView'],
    },
    cloud: {
      ...common,
      'server/src/auth/crypto.ts': ['verifyPassword'],
      'web/src/player/playback.ts': ['Playback'],
    },
  };
  for (const [side, modules] of Object.entries(internal)) {
    const app = join(root, 'apps', side);
    const ts = createRequire(join(app, 'package.json'))('typescript');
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
