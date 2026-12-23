import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Integrations } from '../../../apps/edge/server/dist/integrations/store.js';

test('撤销所有者时只结束该所有者的会话', t => {
  const apps = new Integrations(':memory:');
  t.after(() => apps.close());
  const first = apps.createSession('admin:1', 'a', 'mse');
  const second = apps.createSession('admin:2', 'a', 'mse');
  apps.revokeOwner('admin:1');
  assert.equal(apps.allowsPlayback(first.key, 'mse'), false);
  assert.equal(apps.allowsPlayback(second.key, 'mse'), true);
});
