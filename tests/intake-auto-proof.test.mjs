import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { spawnCodexGroup } from '../src/codex-process-group.mjs';
import { verifyIntakeAutoRecovery } from '../src/intake-auto-proof.mjs';

const runFile = promisify(execFile);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function identity() {
  const dispatch = { id: randomUUID(), target: randomUUID(), externalRef: randomUUID(), role: 'executor',
    status: 'unknown', sendCount: 1, exitVerified: false, binding: { taskId: randomUUID(), attemptId: randomUUID() } };
  const observation = { role: 'executor', dispatchId: dispatch.id, threadId: dispatch.target, turnId: dispatch.externalRef,
    source: 'thread/turns/list', status: 'interrupted' };
  return { dispatch, observation };
}

test('automatic recovery declines to archive unsupported or unproven exits', async () => {
  const { dispatch, observation } = identity();
  await assert.rejects(verifyIntakeAutoRecovery({ dispatch, observation: { ...observation, turnId: randomUUID() } }),
    { code: 'turn_unconfirmed' });
  await assert.rejects(verifyIntakeAutoRecovery({ dispatch, observation: { ...observation, status: 'inProgress' } }),
    { code: 'turn_unconfirmed' });
  await assert.rejects(verifyIntakeAutoRecovery({ dispatch, observation }), { code: 'process_registration_missing' });
  await assert.rejects(verifyIntakeAutoRecovery({ dispatch, observation, processEvidence: {
    ...observation, pid: 50001, treeStopped: false, startedAt: new Date().toISOString(), stoppedAt: new Date().toISOString(),
  } }), { code: 'process_exit_unconfirmed' });
});

test('an owned stopped writer archives raw bytes and deleted files without altering the old directory',
  { skip: process.platform !== 'win32' }, async (t) => {
    const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
    const local = join(root, '.devhub');
    await mkdir(local, { recursive: true });
    assert.equal(await realpath(local), local);
    const directory = await mkdtemp(join(local, 'intake-auto-proof-unit-'));
    const writerDirectory = join(directory, 'writer');
    await mkdir(writerDirectory);
    const original = Buffer.from([0x65, 0x61, 0xff, 0x00, 0x0a]);
    const source = join(writerDirectory, 'half.mjs');
    await writeFile(source, original);

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    const observedExit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await observedExit;
      }
      assert.equal(await realpath(directory), directory);
      assert.equal(dirname(directory), local);
      assert.match(basename(directory), /^intake-auto-proof-unit-[a-z0-9]{6}$/i);
      await rm(directory, { recursive: true, force: true });
    });
    await once(child, 'spawn');
    const startedAt = new Date().toISOString();
    const { dispatch, observation } = identity();
    const processEvidence = { ...observation, pid: child.pid, startedAt, stoppedAt: startedAt, treeStopped: true };
    const options = { directory, writerDirectory, dispatch, observation, processEvidence, editableFiles: ['half.mjs', 'deleted.mjs'] };
    await assert.rejects(verifyIntakeAutoRecovery(options), { code: 'process_still_present' });
    await runFile(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
      { timeout: 8000, windowsHide: true });
    await observedExit;
    processEvidence.stoppedAt = new Date().toISOString();

    const proof = await verifyIntakeAutoRecovery(options);
    assert.equal(proof.threadId, dispatch.target);
    assert.equal(proof.historyStatus, 'interrupted');
    assert.equal(proof.processTreeExited, true);
    const contents = await readFile(proof.archivePath);
    assert.equal(proof.archivedSha256, sha256(contents));
    const capsule = JSON.parse(contents);
    assert.equal(capsule.attemptId, dispatch.binding.attemptId);
    assert.deepEqual(capsule.files, [
      { path: 'deleted.mjs', missing: true },
      { path: 'half.mjs', sha256: sha256(original), contentsBase64: original.toString('base64') },
    ]);
    assert.deepEqual(await readFile(source), original);

    const repeated = await verifyIntakeAutoRecovery(options);
    assert.equal(repeated.archivePath, proof.archivePath);
    assert.equal(repeated.archivedSha256, proof.archivedSha256);
    await writeFile(source, 'different bytes');
    await assert.rejects(verifyIntakeAutoRecovery(options), { code: 'archive_conflict' });
    assert.deepEqual(await readFile(proof.archivePath), contents);
  });

test('the registered Windows Job must be gone before interrupted bytes can become an archive',
  { skip: process.platform !== 'win32', timeout: 30000 }, async (t) => {
    const local = join(await realpath(fileURLToPath(new URL('..', import.meta.url))), '.devhub');
    await mkdir(local, { recursive: true });
    const directory = await mkdtemp(join(local, 'intake-auto-proof-job-'));
    const writerDirectory = join(directory, 'writer');
    await mkdir(writerDirectory);
    const path = join(writerDirectory, 'half.mjs');
    await writeFile(path, 'before');
    const jobName = 'DevHub.Codex.' + randomUUID();
    const child = spawnCodexGroup({ executable: process.execPath,
      args: ['-e', 'require("node:fs").writeFileSync("half.mjs","incomplete"); console.log("written"); setInterval(()=>{},1000)'],
      cwd: writerDirectory, env: { SystemRoot: process.env.SystemRoot }, jobName, duplex: true });
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      assert.equal(dirname(await realpath(directory)), local);
      assert.match(basename(directory), /^intake-auto-proof-job-[a-z0-9]{6}$/i);
      await rm(directory, { recursive: true, force: true });
    });
    const written = once(child.stdout, 'data');
    child.startCodex();
    assert.match((await written)[0].toString(), /written/);
    const { dispatch, observation } = identity();
    const options = { directory, writerDirectory, dispatch, observation,
      processEvidence: { ...observation, jobName }, editableFiles: ['half.mjs'] };
    await assert.rejects(verifyIntakeAutoRecovery(options), { code: 'process_exit_unconfirmed' });
    await assert.rejects(stat(join(directory, 'recovery-evidence')), { code: 'ENOENT' });
    child.stdin.end();
    await closed;
    const proof = await verifyIntakeAutoRecovery(options);
    assert.equal(proof.processTreeExited, true);
    assert.deepEqual(proof.archivedFiles, [{ path: 'half.mjs', sha256: sha256('incomplete') }]);
    assert.equal(await readFile(path, 'utf8'), 'incomplete');
  });
