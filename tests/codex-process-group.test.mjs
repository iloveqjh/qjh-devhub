import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isCodexGroupStopped, spawnCodexGroup, validCodexJobName } from '../src/codex-process-group.mjs';

const options = { skip: process.platform !== 'win32', timeout: 30000 };
const jobName = () => 'DevHub.Codex.' + randomUUID();

async function fixture(t, script, args = [], duplex = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'DevHub-进程组-'));
  const file = join(cwd, 'synthetic CLI.cjs');
  await writeFile(file, script);
  const job = jobName();
  const env = { SystemRoot: process.env.SystemRoot, DEVHUB_TEST_MARKER: '合成' };
  const child = spawnCodexGroup({ executable: process.execPath, args: [file, ...args], cwd, env, jobName: job, duplex });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await rm(cwd, { recursive: true, force: true });
  });
  return { child, job, cwd, closed, output: () => ({ stdout, stderr }) };
}

test('Windows JSON line transport preserves UTF-8 and closes its descendants when the host pipe closes', options, async t => {
  const run = await fixture(t, `
    const { spawn } = require('node:child_process');
    const { createInterface } = require('node:readline');
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 25000)'], { stdio:'ignore', windowsHide:true });
    const input = createInterface({ input: process.stdin });
    input.on('line', text => process.stdout.write(JSON.stringify({ command: JSON.parse(text), child: child.pid }) + '\\n'));
  `, [], true);
  const command = { id: 1, method: '测试', instruction: '只改合成目录' };
  run.child.startCodex();
  run.child.stdin.write(JSON.stringify(command) + '\n');
  await until(() => run.output().stdout.includes('\n'));
  const response = JSON.parse(run.output().stdout);
  assert.deepEqual(response.command, command);
  assert.match(run.output().stderr, /DEVHUB_JOB_CHILD [1-9][0-9]*/);
  assert.ok(exists(response.child));
  assert.equal(await isCodexGroupStopped(run.job), false);
  run.child.stdin.end();
  await run.closed;
  await until(() => !exists(response.child));
  assert.equal(await isCodexGroupStopped(run.job), true);
});

function exists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function until(check) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('Synthetic process did not reach the expected state.');
}

test('Windows supervisor gates launch and preserves arguments, both streams, environment and exit status', options, async t => {
  const args = ['', 'two words', '引号"和空格 ', 'tail\\', 'a\\\\"q', '$(synthetic)&echo'];
  const run = await fixture(t, `
    require('node:fs').writeFileSync('started', '');
    process.stdout.write(JSON.stringify([process.argv.slice(2), process.cwd(), process.env.DEVHUB_TEST_MARKER]));
    process.stderr.write('synthetic stderr');
  `, args);
  await delay(120);
  await assert.rejects(stat(join(run.cwd, 'started')), { code: 'ENOENT' });
  run.child.startCodex();
  run.child.startCodex();
  const [code, signal] = await run.closed;
  assert.equal(code, 0, run.output().stderr);
  assert.equal(signal, null);
  assert.deepEqual(JSON.parse(run.output().stdout), [args, run.cwd, '合成']);
  assert.equal(run.output().stderr, 'synthetic stderr');
  assert.equal(await isCodexGroupStopped(run.job), true);
  assert.equal(validCodexJobName(run.job), true);
  assert.equal(await isCodexGroupStopped('foreign-job'), false);
});

for (const stop of ['kill', 'owner-eof']) {
  test('Windows releases the entire live synthetic process tree on ' + stop, options, async t => {
    const run = await fixture(t, `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 25000)'], { stdio:'ignore', windowsHide:true });
      process.stdout.write(JSON.stringify([process.pid, child.pid]) + '\\n');
      setTimeout(()=>{}, 25000);
    `);
    run.child.startCodex();
    await until(() => run.output().stdout.includes('\n'));
    const pids = JSON.parse(run.output().stdout.trim());
    assert.ok(pids.every(exists));
    assert.equal(await isCodexGroupStopped(run.job), false);
    if (stop === 'kill') run.child.kill();
    else run.child.stdin.end();
    const [code, signal] = await run.closed;
    assert.ok(signal || code !== 0);
    await until(() => pids.every(pid => !exists(pid)));
    assert.equal(await isCodexGroupStopped(run.job), true);
  });
}
