import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp } from '../../server/dist/app.js';

const origin = 'https://media.example.org';
const { generateSecret, generateSync } = createRequire(new URL('../../server/package.json', import.meta.url))('otplib');
const secret = generateSecret();
const client = () => randomBytes(32).toString('base64url');

async function fixture(t) {
  const webDist = await mkdtemp(join(tmpdir(), 'cloud-web-'));
  t.after(() => rm(webDist, {force:true,recursive:true}));
  await mkdir(join(webDist, 'assets'));
  for (const name of ['index.html','player.html','assets/a.js']) await writeFile(join(webDist, name), '<head></head>' + name);
  const secretFile = join(webDist, 'fixture');
  await writeFile(secretFile, secret);
  const auth = { mode: 'server', secretFile, stateFile: join(webDist, 'state.json') };
  const app = await buildApp({ auth, databasePath: ':memory:', basePath: '/media', publicUrl: origin, webDist });
  t.after(() => app.close());
  const request = (method, path, payload, headers={}) => app.inject({ method, url:'/media'+path, payload, headers });
  const headers = { origin, 'x-requested-with': 'changfeng' };
  const login = await request('POST','/api/auth/login',{ code: generateSync({ secret }) },headers);
  assert.equal(login.statusCode,200, login.body);
  assert.match(login.headers['set-cookie'], /Path=\/media\/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800/);
  const cookie = login.headers['set-cookie'].split(';')[0];
  headers.cookie = cookie;
  const admin = (method, path, payload) => request(method, path, payload, headers);
  return { app, request, admin };
}

test('本地模式直接开放回环管理接口，拒绝外部主机名及跨站操作', async t => {
  const app = await buildApp({ auth: { mode: 'local' }, databasePath: ':memory:' });
  t.after(() => app.close());
  assert.equal((await app.inject('/api/streams')).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/streams', headers: { host: 'external.example' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/push/nodes', payload: { name: 'test' },
    headers: { origin, 'x-requested-with': 'changfeng' } })).statusCode, 403);
});

test('刷新不带尾斜杠的管理首页时，先跳转到会话 Cookie 路径并保留查询参数', async t => {
  const { request, admin } = await fixture(t);
  for (const query of ['', '?from=a%2Fb&filter=1&filter=2']) {
    // 浏览器访问 /media 时不会发送 Path=/media/ 的 Cookie。
    const entry = await request('GET', query);
    assert.equal(entry.statusCode, 302);
    assert.equal(entry.headers.location, '/media/' + query);
    const target = entry.headers.location.slice('/media'.length);
    assert.match((await request('GET', target)).body, /Verification code/);
    assert.match((await admin('GET', target)).body, /index\.html/);
  }
});

test('Cloud 子路径隔离管理、节点和播放，退出后原会话失效', async t => {
  const {app,request,admin}=await fixture(t);
  assert.equal((await app.inject('/api/health')).statusCode,404);
  assert.equal((await request('GET','/api/health')).json().status,'ok');
  assert.match((await request('GET','/nodes')).body,/Verification code/);
  assert.equal((await request('POST','/api/auth/login',{code:'123456'},{origin})).statusCode,403);
  assert.match((await admin('GET','/nodes')).body,/<base href="\/media\/">/);
  assert.match((await request('GET','/player.html')).body,/player.html/);
  assert.match((await request('GET','/assets/a.js')).headers['content-type'],/javascript/);
  assert.equal((await request('GET','/assets/no.js')).statusCode,404);
  assert.equal((await request('GET','/api/streams')).statusCode,401);
  assert.deepEqual((await admin('GET','/api/streams')).json(),{items:[]});
  assert.equal((await request('GET','/api/push/nodes')).statusCode,401);
  assert.equal((await request('GET','/api/integrations/apps')).statusCode,401);
  assert.equal((await request('POST','/api/play/sessions',{})).statusCode,401);
  assert.equal((await request('GET','/api/push/streams/control')).statusCode,401);
  for (const path of ['/api/auth/users','/api/recordings','/api/onvif','/api/cascade','/dashboard']) {
    assert.equal((await admin('GET',path)).statusCode,404);
  }
  assert.equal((await admin('POST','/api/auth/password',{})).statusCode,404);
  assert.equal((await admin('POST','/api/auth/logout',{})).statusCode,200);
  assert.equal((await admin('GET','/api/streams')).statusCode,401);
});

test('直播授权只绑定首个播放器，应用撤销后禁止取片', async t => {
  const {app,request,admin}=await fixture(t);
  const {node, token}= (await admin('POST','/api/push/nodes',{name:'东区'})).json();
  await app.listen({host:'127.0.0.1',port:0});
  const {WebSocket}=createRequire(new URL('../../server/package.json', import.meta.url))('ws');
  const ws = new WebSocket('ws://127.0.0.1:'+app.server.address().port+'/media/api/push/streams/control',
    { headers: {'X-WebRTSP-Node':node.id,'X-WebRTSP-Token':token} });
  t.after(()=>ws.terminate());
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)});
  ws.send(JSON.stringify({type:'sources',sources:[{id:'CAM001',name:'入口'}]}));
  for(let i=0;i<100 && !(await admin('GET','/api/streams')).json().items.length;i++) await new Promise(r=>setTimeout(r,10));
  const reg= (await admin('POST','/api/integrations/apps',{name:'Changfeng'})).json();
  const basic=Buffer.from(reg.client_id+':'+reg.client_secret).toString('base64');
  const grant=await request('POST','/api/live/token','grant_type=client_credentials',
    {'content-type':'application/x-www-form-urlencoded',authorization:'Basic '+basic});
  const bearer={authorization:'Bearer '+grant.json().access_token};
  const list=(await request('GET','/api/live/sources',undefined,bearer)).json().items;
  const sourceId='cascade:'+node.id+':CAM001';
  assert.deepEqual(list,[{id:sourceId,name:'入口',available:true}]);
  assert.equal((await request('POST','/api/live/sessions',{sourceId:'missing'},bearer)).statusCode,404);
  const session=(await request('POST','/api/live/sessions',{sourceId},bearer)).json();
  assert.ok(session.url.startsWith(origin+'/media/player.html?session='));
  const url=new URL(session.hlsUrl).pathname.slice('/media'.length);
  const media={authorization:'Bearer '+session.playbackToken,'x-player-id':client()};
  assert.equal((await request('OPTIONS',url)).headers['access-control-allow-origin'],'*');
  assert.equal((await request('GET',url)).statusCode,403);
  const message = new Promise(resolve=>ws.once('message',data=>resolve(JSON.parse(data))));
  const loading=request('GET',url,undefined,media).then(r=>r);
  const start = await message;
  assert.equal(start.type,'start');
  const put = (name,body) => request('PUT','/api/push/streams/'+start.streamId+'/'+name,Buffer.from(body),
    {authorization:'Bearer '+start.uploadToken,'content-type':'application/octet-stream'});
  for (const [name,body] of [['init.mp4','init'],['0.m4s','part'],['index.m3u8','#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000000,\n0.m4s\n']]){
    const response=await put(name,body);
    assert.ok(response.statusCode<300,response.body);
  }
  await loading;
  const manifest=await request('GET',url,undefined,media);
  assert.equal(manifest.statusCode,200,manifest.body);
  const partUrl=url.replace('index.m3u8',manifest.body.trim().split('\n').at(-1));
  assert.equal((await request('GET',partUrl,undefined,media)).body,'part');
  assert.equal((await request('GET',partUrl,undefined,{...media,'x-player-id':client()})).statusCode,403);
  const path='/api/live/sessions/'+session.id;
  assert.equal((await request('POST',path+'/keepalive',undefined,bearer)).statusCode,200);
  assert.equal((await admin('POST','/api/integrations/apps/'+reg.id+'/rotate')).statusCode,200);
  assert.equal((await request('GET',partUrl,undefined,media)).statusCode,403);
  assert.equal((await request('GET','/api/live/sources',undefined,bearer)).statusCode,401);
  ws.terminate();
});

test('Cloud 未预期异常仅记录安全堆栈、错误码和请求标识', async t => {
  const app = await buildApp({ auth: { mode: 'local' }, databasePath: ':memory:' });
  t.after(() => app.close());
  const secret = randomBytes(16).toString('hex');
  const errors = [];
  t.mock.method(app.log, 'error', entry => errors.push(entry));
  app.get('/failure/:value', async () => {
    throw Object.assign(new Error('rtsp://admin:' + secret + '@camera'), { code: 'ECONNREFUSED' });
  });
  const response = await app.inject('/failure/' + secret + '?session=' + secret);
  assert.equal(response.statusCode, 500);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].event, 'http.failed');
  assert.equal(errors[0].requestId, response.headers['x-request-id']);
  assert.equal(errors[0].exception.code, 'ECONNREFUSED');
  assert.ok(errors[0].exception.stack.length);
  assert.ok(!JSON.stringify([errors, response.body]).includes(secret));
});

test('Cloud 等待媒体和重复请求离线源时不逐片告警，其他服务故障仍告警', async t => {
  const { ApiError } = await import('../../server/dist/core/http.js');
  const app = await buildApp({ auth: { mode: 'local' }, databasePath: ':memory:' });
  t.after(() => app.close());
  const warnings = [];
  t.mock.method(app.log, 'warn', entry => warnings.push(entry));
  app.get('/api/live/hls/check/:code/poll', async request => {
    throw new ApiError(503, request.params.code, '服务不可用');
  });
  for (const code of ['STREAM_PENDING', 'SOURCE_OFFLINE', 'SOURCE_UNAVAILABLE', 'SOURCE_OFFLINE', 'OTHER']) {
    const result = await app.inject('/api/live/hls/check/' + code + '/poll');
    assert.equal(result.statusCode, 503);
    assert.equal(result.headers['retry-after'], '2');
  }
  assert.deepEqual(warnings.map(item => item.code), ['OTHER']);
});
