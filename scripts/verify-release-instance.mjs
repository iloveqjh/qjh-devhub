import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const privateEnvironment = /^(DEVHUB_|NODE_OPTIONS$|NODE_ENV$)/i;
export const isolatedEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !privateEnvironment.test(key)));
const commandTimeout = 240_000;

function redact(message) {
  return message.split(/\r?\n/).filter((line) => !line.includes('登录码')).join('\n')
    .replace(/\b(cookie|token|password|authorization)=\S+/gi, '$1=[redacted]')
    .trim().slice(-1700);
}

function launch(file, args, cwd, environment = {}) {
  const child = spawn(file, args, {
    cwd, env: { ...isolatedEnvironment, ...environment }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let error;
  child.stdout.setEncoding('utf8').on('data', (data) => { stdout = (stdout + data).slice(-65_536); });
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr = (stderr + data).slice(-65_536); });
  const ended = new Promise((complete) => {
    child.on('error', (failure) => { error = failure; });
    child.on('close', (code, signal) => complete({ code, signal, error, stdout, stderr: redact(stderr) }));
  });
  return { child, ended, read: () => stdout };
}

function untilEnd(started, timeout = commandTimeout) {
  return new Promise((complete) => {
    const timer = setTimeout(() => complete(null), timeout);
    started.ended.then((value) => { clearTimeout(timer); complete(value); });
  });
}

async function terminate(started) {
  if (!started.child.pid || started.child.exitCode !== null || started.child.signalCode !== null) return;
  // Use only the PID produced by the controlled launch. This stops its Windows wrapper and worker together.
  const kill = launch('taskkill.exe', ['/PID', String(started.child.pid), '/T', '/F']);
  await untilEnd(kill, 5_000);
}

export async function command(file, args, cwd) {
  const started = launch(file, args, cwd);
  const completed = await untilEnd(started);
  if (!completed) {
    await terminate(started);
    throw new Error('The isolated command exceeded its time limit.');
  }
  if (completed.error) throw completed.error;
  return completed;
}

export function requireSuccess(completed, title) {
  if (completed.code !== 0) throw new Error(`${title} failed (exit ${completed.code ?? completed.signal}). ${completed.stderr}`);
  return completed;
}

async function localPort() {
  const temporary = createServer();
  try {
    await new Promise((ready, fail) => temporary.once('error', fail).listen(0, '127.0.0.1', ready));
    return temporary.address().port;
  } finally {
    await new Promise((closed) => temporary.close(closed));
  }
}

// The Windows launcher remains the actual entry. A QA-only marker lets its Node server
// enter its own normal SIGINT shutdown handler instead of leaving database locks behind.
const gracefulStop = Buffer.from(`
import { existsSync } from 'node:fs';
const marker = process.env.DEVHUB_RELEASE_VERIFY_STOP;
if (marker && process.argv[1]?.replaceAll('\\\\', '/').endsWith('/src/server.mjs')) {
  const watcher = setInterval(() => {
    if (existsSync(marker) && process.listenerCount('SIGINT')) {
      clearInterval(watcher);
      process.emit('SIGINT');
    }
  }, 80);
  watcher.unref();
}
`).toString('base64');

export async function withWindowsInstance({ root, data, marker }, verify) {
  const port = await localPort();
  const origin = `http://127.0.0.1:${port}`;
  const started = launch('cmd.exe', ['/d', '/c', '启动工作台.cmd'], root, {
    DEVHUB_DATA: data, DEVHUB_PORT: String(port), DEVHUB_RELEASE_VERIFY_STOP: marker,
    NODE_OPTIONS: `--import=data:text/javascript;base64,${gracefulStop}`,
  });
  let result;
  let failure;
  try {
    let code;
    for (let round = 0; round < 300; round++) {
      code = /登录码[^\r\n]*[：:]\s*([\da-f]{32})/i.exec(started.read())?.[1];
      if (code) break;
      if (started.child.exitCode !== null || started.child.signalCode !== null) {
        const completed = await started.ended;
        throw new Error(`The Windows launcher exited before login. ${completed.stderr} ${redact(completed.stdout)}`);
      }
      await sleep(200);
    }
    if (!code || !started.read().includes(origin)) throw new Error('The isolated Windows launcher did not produce login on its allocated loopback port.');
    result = await verify(new OwnerApi(origin, code));
  } catch (error) {
    failure = error;
  } finally {
    await writeFile(marker, '', { flag: 'wx' });
    const closed = await untilEnd(started, 10_000);
    if (!closed) await terminate(started);
    if (closed?.code !== 0 && !failure) failure = new Error('The isolated instance did not shut down cleanly.');
  }
  if (failure) throw failure;
  return result;
}

export class OwnerApi {
  constructor(origin, code) {
    this.origin = origin;
    this.code = code;
  }

  async request(path, payload, expected = 200) {
    const response = await fetch(this.origin + path, {
      method: payload === undefined ? 'GET' : 'POST',
      redirect: 'error', signal: AbortSignal.timeout(8_000),
      headers: { origin: this.origin, 'x-devhub-request': '1',
        ...(payload !== undefined && { 'content-type': 'application/json' }), ...(this.cookie && { cookie: this.cookie }) },
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
    });
    if (response.status !== expected) throw new Error(`${path} returned HTTP ${response.status}, expected ${expected}.`);
    return response;
  }

  async login() {
    const response = await this.request('/api/session', { code: this.code });
    this.cookie = response.headers.get('set-cookie')?.split(';')[0];
    this.code = undefined;
    if (!this.cookie) throw new Error('Owner session was not issued by the isolated instance.');
  }

  async json(path, body, expected) { return (await this.request(path, body, expected)).json(); }
  async action(name, body) { return (await this.json(`/api/actions/${name}`, body)).result; }
}

export async function directoryFingerprint(root, path = root) {
  const entries = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) entries.push(...await directoryFingerprint(root, child));
    else if (entry.isFile()) entries.push([relative(root, child), sha256(await readFile(child))]);
    else throw new Error('The isolated database contains an unexpected directory entry.');
  }
  return entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
}
