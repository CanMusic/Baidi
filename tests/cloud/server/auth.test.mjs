import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AuthStore } from '../../../apps/cloud/server/dist/auth/store.js';
import { hashPassword } from '../../../apps/cloud/server/dist/auth/crypto.js';

test('Cloud 旧账号升级后可以登录，改密后旧会话失效且重启保留新密码', async t => {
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
    const session = auth.createSession(1);
    assert.equal(auth.findSession(session.token)?.username, 'legacy');
    assert.equal(await auth.resetUser(1, 'changed-password-002', session.token), true);
    assert.equal(auth.findSession(session.token), undefined);
  } finally { auth.close(); }

  const reopened = new AuthStore(file, Buffer.alloc(32, 7));
  try {
    assert.ok(!await reopened.verifyCredentials('legacy', password));
    assert.equal((await reopened.verifyCredentials('legacy', 'changed-password-002'))?.id, 1);
    await assert.rejects(() => reopened.bootstrap('another', password), { code: 'BOOTSTRAP_CLOSED' });
  } finally { reopened.close(); }
});
