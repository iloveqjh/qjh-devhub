import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isCodexGroupStopped, validCodexJobName } from './codex-process-group.mjs';

const worktree = fileURLToPath(new URL('../', import.meta.url));
const runName = /^intake-[a-z0-9][a-z0-9-]{2,69}$/i;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const recipePath = /^[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/i;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const runFile = promisify(execFile);
const maximumSourceBytes = 1024 * 1024;
const maximumArchiveBytes = 8 * 1024 * 1024;
const knownPid = (pid) => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fff_ffff && pid !== process.pid;

export class IntakeAutoRecoveryBlocked extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'IntakeAutoRecoveryBlocked';
    this.code = code;
  }
}

function requireProof(condition, code, message) {
  if (!condition) throw new IntakeAutoRecoveryBlocked(code, message);
}

function isBelow(parent, child) {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function checkBinding(dispatch, observation, processEvidence) {
  const { id, target, externalRef, binding } = dispatch;
  requireProof(dispatch.role === 'executor' && dispatch.status === 'unknown' && dispatch.exitVerified !== true &&
    dispatch.sendCount === 1 && [id, target, externalRef, binding?.taskId, binding?.attemptId].every((value) => uuid.test(value ?? '')),
  'binding_unknown', '原派工、执行尝试或 Codex 回合编号尚无法核对。');
  requireProof(observation?.role === 'executor' && observation.dispatchId === id && observation.threadId === target &&
    observation.turnId === externalRef && observation.source === 'thread/turns/list' && observation.status === 'interrupted',
  'turn_unconfirmed', '原 Codex 回合尚没有可核实的中断记录。');
  requireProof(processEvidence?.dispatchId === id && processEvidence.threadId === target &&
    processEvidence.turnId === externalRef &&
    (validCodexJobName(processEvidence.jobName) || knownPid(processEvidence.pid)),
  'process_registration_missing', '原派工缺少匹配的写手进程登记。');

  if (validCodexJobName(processEvidence.jobName)) return { jobName: processEvidence.jobName };
  const started = Date.parse(processEvidence.startedAt);
  const stopped = Date.parse(processEvidence.stoppedAt);
  const descendants = processEvidence.descendantPids ?? [];
  requireProof(processEvidence.treeStopped === true && Number.isFinite(started) && Number.isFinite(stopped) &&
    started <= stopped && stopped <= Date.now() && Array.isArray(descendants) && descendants.length <= 128 &&
    descendants.every(knownPid) && !descendants.includes(processEvidence.pid) && new Set(descendants).size === descendants.length,
  'process_exit_unconfirmed', '尚无法确认原写手及其子进程全部退出。');
  return { pids: [processEvidence.pid, ...descendants] };
}

function assertNoKnownPid(pids) {
  for (const pid of pids) {
    let absent = false;
    try { process.kill(pid, 0); }
    catch (error) { absent = error.code === 'ESRCH'; }
    requireProof(absent, 'process_still_present', '原写手或已登记子进程仍在运行，或系统尚无法核对。');
  }
}

// Select only the registered process IDs, their direct children and the
// generated run marker. CIM returns no command-line contents to DevHub.
const inspectProcessCommand = [
  "$ErrorActionPreference = 'Stop'",
  "$pids = @($env:DEVHUB_AUTO_PROOF_PIDS.Split(',') | ForEach-Object { [int]$_ })",
  '$marker = $env:DEVHUB_AUTO_PROOF_RUN',
  '$clauses = @($pids | ForEach-Object { "ProcessId=$_", "ParentProcessId=$_" })',
  "$clauses += \"CommandLine LIKE '%$marker%'\"",
  '$matches = @(Get-CimInstance -ClassName Win32_Process -Filter ($clauses -join " OR ") -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {',
  '  [pscustomobject]@{ pid = $_.ProcessId; parentPid = $_.ParentProcessId; createdAt = $_.CreationDate.ToUniversalTime().ToString("o") }',
  '})',
  'ConvertTo-Json -InputObject $matches -Compress',
].join('\n');

async function verifyProcessExit(pids, marker, stoppedAt, signal) {
  requireProof(process.platform === 'win32', 'platform_unverified', '当前系统的原写手进程树退出尚无法核实。');
  assertNoKnownPid(pids);
  let processes;
  try {
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await runFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspectProcessCommand], {
      env: { ...process.env, DEVHUB_AUTO_PROOF_PIDS: pids.join(','), DEVHUB_AUTO_PROOF_RUN: marker },
      timeout: 20_000, windowsHide: true, signal,
    });
    processes = JSON.parse(stdout.trim());
  } catch {
    throw new IntakeAutoRecoveryBlocked('process_scan_failed', 'Windows 未能完成原写手和子进程核对。');
  }

  requireProof(Array.isArray(processes) && processes.every((entry) => Number.isInteger(entry.pid) &&
    Number.isInteger(entry.parentPid) && Number.isFinite(Date.parse(entry.createdAt))),
  'process_scan_failed', 'Windows 未返回可核对的进程身份。');
  const roots = new Set(pids);
  const cutoff = Date.parse(stoppedAt);
  requireProof(!processes.some((entry) => roots.has(entry.pid) || roots.has(entry.parentPid) || Date.parse(entry.createdAt) <= cutoff),
    'process_residual', '还有可归属原写手的进程，已保留写入锁。');
  assertNoKnownPid(pids);
}

async function verifiedRun(directory, writerDirectory) {
  const run = resolve(directory);
  const archiveParent = join(run, 'recovery-evidence');
  const writer = resolve(writerDirectory);
  const local = join(await realpath(worktree), '.devhub');
  requireProof(dirname(run) === local && runName.test(basename(run)) && isBelow(run, writer) && !isBelow(archiveParent, writer) &&
    writer !== archiveParent && await realpath(local) === local && await realpath(run) === run &&
    await realpath(writer) === writer,
  'workspace_scope_invalid', '无法核对原写手的隔离目录，已暂停封存。');
  return { run, writer, archiveParent };
}

async function readFiles(writer, editableFiles) {
  requireProof(Array.isArray(editableFiles) && editableFiles.length > 0 && editableFiles.length <= 20 &&
    editableFiles.every((name) => typeof name === 'string' && name.length <= 160 && recipePath.test(name) &&
      name.split('/').every((part) => !part.endsWith('.'))) &&
    new Set(editableFiles.map((name) => name.toLowerCase())).size === editableFiles.length,
  'archive_scope_invalid', '封存范围与原样例可编辑文件不一致。');
  const files = [];
  let archiveSize = 0;
  for (const path of [...editableFiles].sort()) {
    const source = join(writer, path);
    // Check parents even if the allowed file no longer exists. A deleted file
    // is preserved as such; a junction or symlink is never followed.
    const components = path.split('/');
    let ancestor = writer;
    let missing = false;
    for (const component of components) {
      const candidate = join(ancestor, component);
      const info = await lstat(candidate).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!info) { missing = true; break; }
      requireProof(!info.isSymbolicLink() && await realpath(candidate) === candidate,
        'archive_scope_invalid', '可编辑文件指向了隔离目录外，已暂停封存。');
      ancestor = candidate;
    }
    if (missing) {
      files.push({ path, missing: true });
      continue;
    }
    const info = await lstat(source, { bigint: true });
    requireProof(info.isFile() && info.nlink === 1n && info.size <= BigInt(maximumSourceBytes),
      'archive_source_invalid', '可编辑文件不是独立常规文件或超过封存上限。');
    const stream = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let bytes;
    try {
      const opened = await stream.stat({ bigint: true });
      requireProof(opened.dev === info.dev && opened.ino === info.ino && opened.nlink === 1n &&
        opened.size === info.size && await realpath(source) === source,
      'archive_source_changed', '核对期间半成品仍在变化，已暂停封存。');
      bytes = await stream.readFile();
    } finally {
      await stream.close();
    }
    archiveSize += bytes.length;
    requireProof(bytes.length <= maximumSourceBytes && archiveSize <= maximumArchiveBytes, 'archive_size', '半成品超过封存上限，已保留写入锁。');
    files.push({ path, sha256: sha256(bytes), contentsBase64: bytes.toString('base64') });
  }
  return files;
}

async function writeArchive(parent, path, contents) {
  await mkdir(parent, { recursive: true });
  requireProof(await realpath(parent) === parent, 'archive_scope_invalid', '封存目录指向了隔离目录外。');
  const temporary = join(parent, '.recovery-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    // A complete temporary file precedes the published name. An existing
    // archive is kept and must match the very same interrupted bytes.
    await link(temporary, path).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const stat = await lstat(path);
    requireProof(stat.isFile() && await realpath(path) === path && stat.size === contents.length &&
      (await readFile(path)).equals(contents), 'archive_conflict', '已有半成品记录与当前文件不一致，已暂停恢复。');
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

// This function is for the locally registered, trusted supervisor, not for an
// owner or agent request. Confirming exit precedes writing the archive.
export async function verifyIntakeAutoRecovery({ directory, writerDirectory, dispatch, observation, processEvidence, editableFiles, signal }) {
  const { jobName, pids } = checkBinding(dispatch, observation, processEvidence);
  async function checkGroup() {
    requireProof(await isCodexGroupStopped(jobName), 'process_exit_unconfirmed',
      '原写手或其 Windows 进程树仍在运行，或系统尚无法核对。');
  }
  try {
    const { run, writer, archiveParent } = await verifiedRun(directory, writerDirectory);
    if (jobName) await checkGroup();
    else await verifyProcessExit(pids, basename(run), processEvidence.stoppedAt, signal);
    signal?.throwIfAborted();
    const files = await readFiles(writer, editableFiles);
    const contents = Buffer.from(JSON.stringify({ version: 1, taskId: dispatch.binding.taskId, attemptId: dispatch.binding.attemptId,
      dispatchId: dispatch.id, turnId: dispatch.externalRef, files }, null, 2) + '\n');
    if (jobName) await checkGroup();
    else assertNoKnownPid(pids);
    const unchanged = await readFiles(writer, editableFiles);
    requireProof(JSON.stringify(files) === JSON.stringify(unchanged), 'archive_source_changed', '核对期间半成品仍在变化，已暂停封存。');
    signal?.throwIfAborted();
    const archivePath = join(archiveParent, 'interrupted-' + dispatch.binding.attemptId + '.json');
    await writeArchive(archiveParent, archivePath, contents);
    return {
      threadId: dispatch.target, historyStatus: 'interrupted', processTreeExited: true,
      archivedSha256: sha256(contents), checkedAt: new Date().toISOString(), archivePath,
      archivedFiles: files.map(({ path, sha256: fingerprint, missing }) => ({ path, ...(missing ? { missing } : { sha256: fingerprint }) })),
    };
  } catch (error) {
    if (error instanceof IntakeAutoRecoveryBlocked) throw error;
    throw new IntakeAutoRecoveryBlocked('archive_unavailable', '暂时无法核对或保存半成品，已保留写入锁。');
  }
}
