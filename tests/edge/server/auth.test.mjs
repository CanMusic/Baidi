import { strict as assert } from 'node:assert';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { buildApp } from '../../../apps/edge/server/dist/app.js';
import { createToken, digestToken, hashPassword, verifyPassword, verifyPasswordOrDummy } from '../../../apps/edge/server/dist/auth/crypto.js';
import { AuthStore } from '../../../apps/edge/server/dist/auth/store.js';

test('密码使用独立随机盐哈希并验证输入', async () => {
  const first = await hashPassword('valid-password-123');
  const second = await hashPassword('valid-password-123');

  assert.notEqual(first, second);
  assert.equal(await verifyPassword('valid-password-123', first), true);
  assert.equal(await verifyPassword('different-password-123', first), false);
});

test('未知账号与已知账号使用相同的密码派生参数', async t => {
  const password = 'valid-password-123';
  const encoded = await hashPassword(password);
  const original = crypto.scrypt;
  const calls = [];
  const mock = t.mock.method(crypto, 'scrypt', (input, salt, keyBytes, options, callback) => {
    calls.push({ input, saltBytes: salt.length, keyBytes, options });
    return original(input, salt, keyBytes, options, callback);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await verifyPasswordOrDummy(password, encoded), true);
    assert.equal(await verifyPasswordOrDummy(password), false);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('随机访问令牌使用高熵编码，数据库摘要不包含原令牌', () => {
  const first = createToken();
  const second = createToken();

  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
  assert.notEqual(digestToken(first), first);
  assert.equal(digestToken(first), digestToken(first));
});

test('首次管理员可以用账号密码初始化并直接创建会话', async () => {
  const auth = new AuthStore(':memory:', Buffer.alloc(32, 7));
  try {
    const admin = await auth.bootstrap('operator', 'strong-password-123');
    assert.equal(auth.initialized, true);
    assert.ok(await auth.verifyCredentials('operator', 'strong-password-123'));
    const session = auth.createSession(admin.id);
    assert.equal(auth.findSession(session.token)?.username, 'operator');
    await assert.rejects(() => auth.bootstrap('other', 'another-password-123'), { status: 409, code: 'BOOTSTRAP_CLOSED' });
  } finally { auth.close(); }
});

test('旧认证数据库保留原账号并可创建新账号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'webrtsp-legacy-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'auth.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE auth_users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    passwordHash TEXT NOT NULL,
    totpSecret TEXT NOT NULL,
    totpEnabled INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    lockLevel INTEGER NOT NULL DEFAULT 0,
    lockedUntil INTEGER,
    createdAt INTEGER NOT NULL
  )`);
  const password = 'legacy-password-001';
  db.prepare("INSERT INTO auth_users (username, passwordHash, totpSecret, totpEnabled, createdAt) VALUES ('legacy', ?, 'legacy-value', 1, 1)")
    .run(await hashPassword(password));
  db.close();
  const auth = new AuthStore(file, Buffer.alloc(32, 7));
  try {
    assert.equal((await auth.verifyCredentials('legacy', password))?.id, 1);
    const created = await auth.createUser('new-user', password);
    assert.equal((await auth.verifyCredentials('new-user', password))?.id, created.id);
  } finally { auth.close(); }
});

test('密码三次错误后冻结十五分钟，冻结期正确密码也不能登录', async t => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const auth = new AuthStore(':memory:', Buffer.alloc(32, 9));
  try {
    const admin = await auth.bootstrap('operator', 'strong-password-123');
    auth.recordFailure('operator', '192.0.2.10', now);
    auth.recordFailure('operator', '192.0.2.10', now + 1_000);
    const third = auth.recordFailure('operator', '192.0.2.10', now + 2_000);
    assert.equal(third.lockedUntil, now + 15 * 60_000 + 2_000);
    assert.equal(auth.isLocked('operator', '192.0.2.10', now + 3_000), third.lockedUntil);
    now = third.lockedUntil - 1;
    assert.equal(auth.isLocked('operator', '192.0.2.10'), third.lockedUntil);
    now = third.lockedUntil + 1;
    assert.equal(auth.isLocked('operator', '192.0.2.10'), null);
    const success = await auth.verifyCredentials('operator', 'strong-password-123');
    assert.equal(success.id, admin.id);
    auth.clearAccountFailures('operator');
    assert.deepEqual(auth.recordFailure('operator', '192.0.2.10'), { lockedUntil: null });
  } finally { auth.close(); }
});

test('成功登录清除失败计数，账号重置、停用和启用管理生效', async () => {
  const auth = new AuthStore(':memory:', Buffer.alloc(32, 11));
  try {
    const admin = await auth.bootstrap('operator', 'strong-password-123');
    const created = await auth.createUser('second', 'another-strong-password');
    assert.equal(auth.setUserEnabled(created.id, false), true);
    assert.equal(await auth.verifyCredentials('second', 'another-strong-password'), undefined);
    assert.equal(await auth.resetUser(created.id, 'renewed-password-123'), true);
    assert.equal(auth.getUser(created.id)?.enabled, false);
    assert.equal(await auth.resetUser(admin.id, 'renewed-password-123'), true);
    assert.equal(auth.setUserEnabled(created.id, true), true);
    assert.ok(await auth.verifyCredentials('second', 'renewed-password-123'));
  } finally { auth.close(); }
});

test('首次初始化、登录、冻结和 CSRF 保护通过 HTTP 生效', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const engine = createServer((_request, response) => response.end('{}'));
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const origin = 'http://127.0.0.1:18081';
  const app = await buildApp({ databasePath: ':memory:', go2rtcUrl: `http://127.0.0.1:${engine.address().port}`, authSecret: Buffer.alloc(32, 3), publicUrl: origin });
  t.after(async () => { await app.close(); engine.close(); });
  const bootstrap = await app.inject({ method: 'POST', url: '/api/auth/bootstrap', headers: { origin }, payload: { username: 'operator', password: 'strong-password-123' } });
  assert.equal(bootstrap.statusCode, 201);
  assert.ok(bootstrap.headers['set-cookie'].startsWith('webrtsp_session='));
  const createSession = bootstrap.headers['set-cookie'].split(';')[0];
  const csrfToken = bootstrap.json().csrfToken;
  const login = password => app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin }, payload: { username: 'operator', password } });
  assert.equal((await login('wrong-password')).statusCode, 401);
  assert.equal((await login('wrong-password')).statusCode, 401);
  assert.equal((await login('wrong-password')).statusCode, 423);
  assert.equal((await login('strong-password-123')).statusCode, 423);
  now += 15 * 60_000 + 1;
  const loggedIn = await login('strong-password-123');
  assert.equal(loggedIn.statusCode, 200);
  const cookieHeader = loggedIn.headers['set-cookie'].split(';')[0];
  const headers = { origin, cookie: cookieHeader, 'x-csrf-token': loggedIn.json().csrfToken };
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/settings', headers: { origin, cookie: cookieHeader }, payload: { timeZone: 'UTC' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/settings', headers, payload: { timeZone: 'UTC' } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/auth/status', headers: { cookie: createSession } })).json().user.username, 'operator');
});
