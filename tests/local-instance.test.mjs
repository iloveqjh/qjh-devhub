import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLocalLease } from '../src/local-lease.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

test('both local ports stay signed in in one cookie jar; logging out affects only that port', async (t) => {
  const jar = new Map();
  async function instance(port, code, name) {
    const store = await createStore({ directory: 'memory://' });
    await store.mutate(s => s.projects.push({ id: name, name }));
    const { app } = createApp({ store, port, ownerCode: code, runWorker: false });
    t.after(async () => { await app.close(); await store.close(); });
    return async (url, body) => {
      const host = '127.0.0.1:' + port;
      const response = await app.inject({
        method: body ? 'POST' : 'GET', url, payload: body,
        headers: { host, origin: 'http://' + host, 'x-devhub-request': '1',
          cookie: [...jar].map(([key, value]) => key + '=' + value).join('; ') },
      });
      if (response.headers['set-cookie']) {
        const [key, value] = response.headers['set-cookie'].split(';')[0].split('=');
        if (value) jar.set(key, value); else jar.delete(key);
      }
      return response;
    };
  }
  const first = await instance(49101, 'first-code', '甲账单');
  const second = await instance(49102, 'second-code', '乙账单');
  assert.equal((await first('/api/session', { code: 'first-code' })).statusCode, 200);
  assert.equal((await second('/api/state')).statusCode, 401);
  assert.equal((await second('/api/session', { code: 'second-code' })).statusCode, 200);
  assert.equal(jar.size, 2);
  assert.equal((await first('/api/state')).json().projects[0].name, '甲账单');
  assert.equal((await second('/api/state')).json().projects[0].name, '乙账单');
  assert.equal((await second('/api/logout', {})).statusCode, 200);
  assert.equal((await second('/api/state')).statusCode, 401);
  assert.equal((await first('/api/state')).statusCode, 200);
});

test('Windows recovers abandoned locks, excludes held/ambiguous locks and grants one concurrent recovery', { skip: process.platform !== 'win32' }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'devhub-recovery-fixture-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, '合成账单.lock');
  const guard = path + '.acquiring';
  for (const marker of [guard, path]) {
    // An old process could be suspended after opening the file and before recording its PID.
    const live = await open(marker, 'wx');
    try { await assert.rejects(openLocalLease(path, true), /锁仍被打开/); }
    finally { await live.close(); }
    const release = await openLocalLease(path, true);
    await release();
    await writeFile(marker, '来源不明');
    await assert.rejects(openLocalLease(path, true), /进程号无法识别/);
    assert.equal(await readFile(marker, 'utf8'), '来源不明');
    await rm(marker);
  }
  const exited = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  await once(exited, 'exit');
  await writeFile(path, String(exited.pid));
  await writeFile(guard, String(exited.pid));
  const racers = await Promise.allSettled(Array.from({ length: 4 }, () => openLocalLease(path, true)));
  const owners = racers.filter(result => result.status === 'fulfilled');
  try {
    assert.equal(owners.length, 1);
    assert.equal(await readFile(path, 'utf8'), String(process.pid));
    await assert.rejects(openLocalLease(path, true), /仍存在或无法核对/);
  } finally { await Promise.all(owners.map(owner => owner.value())); }
  const next = await openLocalLease(path, true);
  try {
    await owners[0].value();
    assert.equal(await readFile(path, 'utf8'), String(process.pid));
  } finally { await next(); }
});

test('an interrupted database process reopens with its committed data and a junction cannot create a second owner', {skip: process.platform !== 'win32'}, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'devhub-interrupted-db-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, '合成账单');
  const alias = join(folder, '账单目录连接');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { createStore } = await import(process.argv[1]);
    const store = await createStore({ directory: process.argv[2] });
    await store.mutate(state => state.projects.push({ id: 'bills', name: '合成账单' }));
    process.send('committed');
    setInterval(() => {}, 60000);
  `, new URL('../src/store.mjs', import.meta.url).href, path], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  const ended = once(child, 'exit');
  try {
    await Promise.race([once(child, 'message'), ended.then(() => { throw new Error('合成子进程未完成入库'); })]);
    await symlink(path, alias, 'junction');
    await assert.rejects(createStore({ directory: alias, recoverStaleLock: true }), /仍存在或无法核对/);
  } finally {
    child.kill();
    await ended;
  }
  await writeFile(path + '.lock.acquiring', '');
  const reopened = await createStore({ directory: alias, recoverStaleLock: true });
  try { assert.equal((await reopened.read()).projects[0].name, '合成账单'); }
  finally { await reopened.close(); }
});

test('interactive owner code renewal replaces only the unused code and keeps active sessions', async (t) => {
  const store = await createStore({ directory: 'memory://' });
  const port = 49111;
  const { app, renewOwnerCode } = createApp({ store, port, ownerCode: 'synthetic-initial', runWorker: false });
  t.after(async () => { await app.close(); await store.close(); });
  const host = '127.0.0.1:' + port;
  const headers = { host, origin: 'http://' + host, 'x-devhub-request': '1' };
  const login = code => app.inject({ method: 'POST', url: '/api/session', headers, payload: { code } });
  const unused = renewOwnerCode();
  assert.equal((await login('synthetic-initial')).statusCode, 401);
  const first = await login(unused);
  assert.equal(first.statusCode, 200);
  assert.equal((await login(unused)).statusCode, 401);
  const second = renewOwnerCode();
  assert.notEqual(second, unused);
  const cookie = first.headers['set-cookie'].split(';')[0];
  assert.equal((await app.inject({ url: '/api/state', headers: { host, cookie } })).statusCode, 200);
  assert.equal((await login(second)).statusCode, 200);
});
