import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { managedCheckId, managedCheckSource } from './project-checks.mjs';
import { CodexRunError, launchManagedCodex } from './codex-supervision.mjs';
import { isCodexGroupStopped } from './codex-process-group.mjs';

export { CodexRunError, launchManagedCodex };

const mcp = fileURLToPath(new URL('./mcp.mjs', import.meta.url));
const receiptSchema = fileURLToPath(new URL('./codex-receipt.schema.json', import.meta.url));
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const objectId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const maximumOutput = 512 * 1024;
const profile = 'devhub_managed';
const reportSummary = '本机受管 Codex 已交付，测试结果与范围以同一提交的独立检查为准。';
const defaultRecipes = Object.freeze({
  '修复同一批 CSV 的重复账单': {
    files: ['src/bills/deduplicate.ts', 'tests/bills/deduplicate.test.ts'],
    tests: ['tests/bills/deduplicate.test.ts'],
  },
});

export function readManagedTests(result, tests) {
  const summary = result.stdout?.match(/^# tests (\d+)\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)\r?\n# skipped (\d+)\r?\n# todo (\d+)\r?\n# duration_ms [\d.]+\s*$/m);
  const counts = summary?.slice(1).map(Number);
  if (result.naturalExit !== true || result.timedOut || !Number.isInteger(result.code) || !counts?.every(Number.isSafeInteger)) {
    return { status: 'not_run', reason: '未取得已批准 Node 检查的完整结果。' };
  }
  const [total, passed, failed, cancelled, skipped, todo] = counts;
  if (!total || total !== passed + failed + cancelled + skipped + todo)
    return { status: 'not_run', reason: 'Node 检查没有产生可核对的测试计数。' };
  const details = { total, passed, failed, cancelled, skipped, todo, exitCode: result.code,
    command: `node --test ${tests.join(' ')}`, summary: `${passed}/${total} 项受管 Node 测试通过` };
  if (failed) return { status: 'failed', tests: details, reason: `本机复跑有 ${failed} 项失败。` };
  if (result.code !== 0 || cancelled) return { status: 'not_run', tests: details, reason: '本机复跑未完整执行，请核对运行后恢复。' };
  if (skipped || todo) return { status: 'skipped', tests: details, reason: `本机复跑有 ${skipped + todo} 项未执行（跳过或待实现）。` };
  return { status: 'passed', tests: details, reason: details.summary };
}

function requireThat(condition, message) {
  if (!condition) throw new CodexRunError(message);
}

function localPath(path) {
  return typeof path === 'string' && isAbsolute(path) && !path.startsWith('\\\\');
}

function samePath(first, second) {
  return resolve(first).toLowerCase() === resolve(second).toLowerCase();
}

function descendant(parent, child) {
  const subpath = relative(parent, child);
  return subpath !== '' && subpath !== '..' && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath);
}

function tomlPath(path) {
  return JSON.stringify(path.replaceAll('\\', '/'));
}

async function regularPath(path, directory, allowLinks = false) {
  let stat;
  try { stat = await lstat(path); } catch { throw new CodexRunError('受管仓库或已批准路径不可用。'); }
  requireThat(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && (allowLinks || stat.nlink === 1))
    && samePath(await realpath(path), path), '受管路径必须是本机实体文件或目录。');
}

async function requireAbsent(path, message) {
  try { await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new CodexRunError(message);
}

function paths(list, label) {
  requireThat(Array.isArray(list) && list.length > 0 && list.length <= 8
    && new Set(list).size === list.length && list.every((path) => typeof path === 'string'
      && /^[a-z0-9][a-z0-9._/-]{0,160}$/i.test(path)
      && path.split('/').every((piece) => /^[a-z0-9][a-z0-9._-]*$/i.test(piece) && !piece.endsWith('.'))),
  `${label}必须明确列出本仓库内的安全相对路径。`);
  return [...list];
}

function sourceEnvironment(env) {
  const safe = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|username|userdomain|userprofile|home|appdata|localappdata|programfiles(?:\(x86\))?|programdata|processor_architecture|homedrive|homepath|codex_home)$/i;
  return Object.fromEntries(Object.entries(env).filter(([key]) => safe.test(key)));
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function launch(options) {
  if (options.jobName) return launchManagedCodex(options);
  const { executable, args, cwd, env, signal, timeoutMs, onSpawn } = options;
  return new Promise((resolveResult, reject) => {
    if (signal?.aborted) return reject(new CodexRunError('本机 Codex 运行已取消。'));
    const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let overflow = false;
    let observedExit = false;
    let streamsClosed = false;
    let finishTimer;
    let spawnError;
    let persistence;
    let settled = false;
    const stop = () => { if (!observedExit) child.kill(); };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
      finishTimer ??= setTimeout(() => finish(null), 4_000);
    }, timeoutMs);
    const abort = () => {
      stop();
      finishTimer ??= setTimeout(() => finish(null), 4_000);
    };
    function finish(code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(finishTimer);
      signal?.removeEventListener('abort', abort);
      child.stdout.destroy();
      child.stderr.destroy();
      const uncertain = !observedExit && Number.isSafeInteger(child.pid) && alive(child.pid);
      if (uncertain) child.unref();
      Promise.resolve(persistence).then(() => {
        if (spawnError || overflow || timedOut || signal?.aborted || code === null) {
          const reason = spawnError ? '无法启动已配置的本机程序。' : overflow ? '本机程序输出超出上限。'
            : signal?.aborted ? '本机 Codex 运行已取消。' : '本机程序未能在限定时间正常退出。';
          reject(new CodexRunError(reason, uncertain));
        } else {
          resolveResult({ code, stdout, stderr, naturalExit: observedExit && streamsClosed });
        }
      }, () => reject(new CodexRunError('无法登记本机进程，已停止继续执行。', uncertain)));
    }
    child.once('spawn', () => {
      persistence = Promise.resolve().then(() => onSpawn?.(child.pid));
      persistence.catch(abort);
    });
    child.once('error', (error) => { spawnError = error; });
    child.once('exit', (code) => {
      observedExit = true;
      finishTimer ??= setTimeout(() => finish(code), 3_000);
    });
    child.once('close', (code) => {
      streamsClosed = true;
      finish(code);
    });
    signal?.addEventListener('abort', abort, { once: true });
    for (const [stream, channel] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.setEncoding('utf8').on('data', (value) => {
        if (overflow) return;
        if (channel === 'stdout') stdout += value;
        else stderr += value;
        if (stdout.length + stderr.length > maximumOutput) {
          overflow = true;
          abort();
        }
      });
    }
  });
}

export function readManagedCli(result, repair, persistedReceipt) {
  let turnCompleted = false;
  let message;
  let failure = false;
  let successfulSubmission = false;
  let executedTest = false;
  let executedCommit = false;
  let readHandoff = false;
  let reportedDirection = false;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'turn.completed') turnCompleted = true;
    if (event.type === 'turn.failed') failure = true;
    if (event.type !== 'item.completed') continue;
    const item = event.item;
    if (item?.type === 'agent_message') message = item.text;
    if (item?.type === 'mcp_tool_call' && item.server === 'devhub'
      && item.status === 'completed' && !item.error && !item.result?.isError && !item.result?.is_error) {
      readHandoff ||= item.tool === 'get_handoff';
      reportedDirection ||= item.tool === 'report_direction';
      successfulSubmission ||= item.tool === 'submit_delivery';
    }
    if (item?.type === 'command_execution' && item.exit_code === 0) {
      executedTest ||= /\bnode(?:\.exe)?\b.*--test\b/i.test(item.command ?? '');
      executedCommit ||= /\bgit(?:\.exe)?\b.*\bcommit\b/i.test(item.command ?? '');
    }
  }
  const supervised = result.naturalExit === false && result.code === null && result.processGroupStopped === true
    && Boolean(persistedReceipt?.id) && result.supervisedDeliveryId === persistedReceipt.id;
  requireThat(!failure && (supervised || (result.code === 0 && result.naturalExit === true && turnCompleted)),
    'Codex 轮次或进程未能正常结束。请先核对已保存回执再继续。');
  requireThat(readHandoff && (!repair || (reportedDirection && executedTest && executedCommit)),
    'Codex 未留下当前读包、方向、测试和提交的执行回执。');
  requireThat(successfulSubmission || supervised, 'Codex 未完成真实 MCP 回传。');
  let final;
  try { final = JSON.parse(message); } catch { /* A stopped turn can end before its final message. */ }
  const hasFinalReceipt = final && Object.keys(final).length === 1 && typeof final.deliveryId === 'string';
  requireThat((supervised && !turnCompleted) || hasFinalReceipt, 'Codex 回执缺少交付编号。');
  requireThat(persistedReceipt?.id && (!final || !Object.hasOwn(final, 'deliveryId') || (hasFinalReceipt && final.deliveryId === persistedReceipt.id)),
    'Codex 回执与当前授权的持久交付不一致。');
  return { code: result.code, turnCompleted, naturalExit: result.naturalExit,
    method: supervised ? 'supervisor_stop' : 'natural', ...(supervised && { processGroupStopped: true }),
    deliveryId: persistedReceipt.id };
}

export function createCodexExecutor({
  workspaceRoot, repository, codexExecutable, gitExecutable, port = 4180, proxy,
  recipes = defaultRecipes, runProcess = launch, env = process.env,
} = {}) {
  const enabled = process.platform === 'win32' && [workspaceRoot, repository, codexExecutable, gitExecutable].every(localPath)
    && basename(dirname(gitExecutable)).toLowerCase() === 'cmd' && Boolean(recipes) && typeof recipes === 'object' && !Array.isArray(recipes);
  const safeEnv = sourceEnvironment(env);
  const gitRoot = enabled ? resolve(dirname(gitExecutable), '..') : null;
  const allowNoHooks = enabled ? resolve(repository, '.git', 'devhub-disabled-hooks') : null;
  const gitEnv = { ...safeEnv, GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_DIR: enabled ? resolve(repository, '.git') : undefined, GIT_WORK_TREE: repository };

  function processOptions(executable, args, signal, extra = {}) {
    return { executable, args, cwd: repository, env: safeEnv, signal, timeoutMs: 20_000, ...extra };
  }

  async function git(args, signal) {
    const result = await runProcess(processOptions(codexExecutable, [
      ...sandboxArgs(gitExecutable), '--no-replace-objects',
      '-c', `core.hooksPath=${allowNoHooks}`, '-c', 'commit.gpgSign=false', '-c', 'core.fsmonitor=false', ...args,
    ], signal, { env: gitEnv }));
    requireThat(result.code === 0 && result.naturalExit !== false && !result.timedOut, '受管仓库 Git 检查或提交失败。');
    return result.stdout;
  }

  async function checkRepository(signal) {
    requireThat(enabled && Number.isInteger(port) && port >= 1024 && port <= 65535
      && descendant(workspaceRoot, repository) && samePath(dirname(repository), workspaceRoot),
    '本机 Codex 只运行于显式配置的独立受管仓库。');
    await regularPath(workspaceRoot, true);
    await regularPath(repository, true);
    await regularPath(resolve(repository, '.git'), true);
    if (runProcess === launch) {
      await regularPath(codexExecutable, false, true);
      await regularPath(gitExecutable, false, true);
      await regularPath(gitRoot, true);
    }
    await requireAbsent(allowNoHooks, '受管仓库的禁用钩子路径不可用。');
    await requireAbsent(resolve(repository, '.codex'), '受管合成仓库不能包含能够改变执行配置的 .codex 目录。');
    await preflight(signal);
    const top = (await git(['rev-parse', '--show-toplevel'], signal)).trim();
    const metadata = (await git(['rev-parse', '--git-common-dir'], signal)).trim();
    requireThat(top && samePath(top, repository) && samePath(resolve(repository, metadata), resolve(repository, '.git'))
      && !(await git(['remote'], signal)).trim(), '请使用没有远程地址、元数据独立的合成仓库。');
    const config = await git(['config', '--local', '--name-only', '--list'], signal);
    requireThat(!config.split(/\r?\n/).some((key) => /^(alias|filter|include(?:if)?|diff|merge|credential|http|url|remote|submodule|extensions)\./i.test(key)),
      '受管仓库含有未获准的 Git 配置。');
  }

  async function planFor(handoff, context = {}) {
    await checkRepository(context.signal);
    const title = context.task?.title ?? handoff.title;
    const recipe = typeof title === 'string' && Object.hasOwn(recipes, title) ? recipes[title] : null;
    requireThat(recipe && sha.test(handoff.baselineRef ?? ''), '当前任务没有获准的演示规则或完整 Git 基线。');
    const files = paths(recipe.files, '可更改文件');
    const tests = paths(recipe.tests, '测试文件');
    const fixedCheck = handoff.criterionRules?.some(({ source }) => source === managedCheckSource);
    requireThat(tests.every((path) => /\.test\.(?:c?js|mjs|mts|ts)$/i.test(path))
      && tests.every((path) => fixedCheck ? !files.includes(path) : files.includes(path)),
    fixedCheck ? '受管验收的固定检查文件须在获准修改清单之外。' : '需配置仓库内明确的 Node 测试文件。');
    const plan = { repository, baseline: handoff.baselineRef, files, tests };
    await checkFiles(plan, context.signal);
    if (fixedCheck) {
      plan.fixedTests = [];
      for (const path of tests) {
        const blob = (await git(['rev-parse', '--verify', `${plan.baseline}:${path}`], context.signal)).trim();
        requireThat(sha.test(blob), '固定检查文件无法绑定交接基线。');
        plan.fixedTests.push({ path, blob });
      }
      await verifyFixedTests(plan, context.signal);
    }
    return plan;
  }

  async function checkFiles(plan, signal) {
    for (const path of new Set([...plan.files, ...plan.tests])) {
      const file = resolve(repository, path);
      requireThat(descendant(repository, file), '已批准路径超出了受管仓库。');
      await regularPath(file, false);
      await git(['ls-files', '--error-unmatch', '--', path], signal);
    }
  }

  async function verifyFixedTests(plan, signal) {
    for (const { path, blob } of plan.fixedTests ?? []) {
      await regularPath(resolve(repository, path), false);
      const actual = (await git(['hash-object', '--no-filters', '--', path], signal)).trim();
      requireThat(actual === blob, '固定检查文件与交接基线不一致。');
    }
  }

  async function state(plan, signal) {
    const head = (await git(['rev-parse', 'HEAD'], signal)).trim();
    const raw = await git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching'], signal);
    const changes = raw.split('\0').filter(Boolean);
    requireThat(changes.every((row) => /^[ M][ M] /.test(row) && plan.files.includes(row.slice(3))),
      '仓库出现未经批准的改动、未跟踪文件或忽略文件。');
    return { head, changes };
  }

  async function inspect(handoff, context = {}) {
    const plan = await planFor(handoff, context);
    const current = await state(plan, context.signal);
    requireThat(current.head === plan.baseline && current.changes.length === 0, '批准前需要干净的、位于当前交接基线的受管仓库。');
    return plan;
  }

  function permissionArgs() {
    const windowsPath = Object.entries(safeEnv).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
    return ['windows.sandbox=mxc',
      `permissions.${profile}={extends=":workspace",filesystem={":root"="deny",":minimal"="read",":tmpdir"="deny",":slash_tmp"="deny",${tomlPath(gitRoot)}="read",":workspace_roots"={"."="write",".git"="write"}},network={enabled=false}}`,
      `default_permissions="${profile}"`,
      'shell_environment_policy.exclude=["DEVHUB_MCP_TOKEN","DEVHUB_PORT","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY"]',
      `shell_environment_policy.set={GIT_CONFIG_GLOBAL="NUL",GIT_CONFIG_NOSYSTEM="1",NODE_OPTIONS="--preserve-symlinks --preserve-symlinks-main",GIT_DIR=${tomlPath(resolve(repository, '.git'))},GIT_WORK_TREE=${tomlPath(repository)},PATH=${JSON.stringify([dirname(gitExecutable), windowsPath].join(';'))}}`,
    ].flatMap((entry) => ['-c', entry]);
  }

  function sandboxArgs(executable) {
    return [...permissionArgs(), 'sandbox', '--cd', repository, '--include-managed-config', '--permission-profile', profile, '--', executable];
  }

  async function preflight(signal) {
    const result = await runProcess(processOptions(codexExecutable, [...sandboxArgs('cmd.exe'), '/d', '/c', 'echo DEVHUB_MXC_OK'], signal));
    requireThat(result.code === 0 && result.naturalExit !== false && result.stdout.trim() === 'DEVHUB_MXC_OK', '本机 Windows MXC 隔离探测未通过。');
  }

  async function test(plan, signal) {
    const args = ['--preserve-symlinks', '--preserve-symlinks-main', '--permission', `--allow-fs-read=${repository}`,
      '--test-isolation=none', '--test-reporter=tap', '--test', ...plan.tests];
    const result = await runProcess(processOptions(codexExecutable, [...sandboxArgs(process.execPath), ...args], signal, { timeoutMs: 60_000 }));
    return readManagedTests(result, plan.tests);
  }

  async function verifiedCommit(plan, commitSubject, signal) {
    await checkFiles(plan, signal);
    const { head, changes } = await state(plan, signal);
    requireThat(!changes.length, '验证提交时受管仓库必须干净。');
    const commits = (await git(['rev-list', '-n', '1', '--parents', head], signal)).trim().split(' ');
    requireThat(sha.test(head) && commits.length === 2 && commits[0] === head && commits[1] === plan.baseline,
      '只允许交接基线之上的一个受管提交。');
    requireThat((await git(['show', '-s', '--format=%s', head], signal)).trim() === commitSubject,
      '提交未绑定当前受管运行，需人工核对。');
    const diff = (await git(['diff', '--name-status', '--no-renames', '-z', plan.baseline, head, '--'], signal)).split('\0').filter(Boolean);
    const changedFiles = diff.filter((_, index) => index % 2 === 1);
    requireThat(changedFiles.length > 0 && diff.length === changedFiles.length * 2
      && diff.every((entry, index) => index % 2 === 0 ? entry === 'M' : plan.files.includes(entry)),
    '提交含有未经批准的文件、增删或移动。');
    return { commit: head, changedFiles };
  }

  function activeEnv(grant) {
    const token = typeof grant === 'string' ? grant : grant?.token;
    requireThat(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token), '本机 Codex 缺少当前交接授权。');
    const variables = { ...safeEnv, DEVHUB_MCP_TOKEN: token, DEVHUB_PORT: String(port), NO_PROXY: '127.0.0.1,localhost,::1' };
    if (proxy) {
      let address;
      try { address = new URL(proxy); } catch { throw new CodexRunError('配置的本机代理地址无效。'); }
      requireThat(['http:', 'https:'].includes(address.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)
        && !address.username && !address.password, '受管 Codex 仅接受显式的本机代理。');
      variables.HTTP_PROXY = proxy;
      variables.HTTPS_PROXY = proxy;
    }
    return variables;
  }

  async function invoke({ stage, handoff, grant, signal, onStep, extra, findPersistedReceipt }) {
    const repair = stage === 'repair';
    const tools = repair ? ['get_handoff', 'report_direction', 'submit_delivery'] : ['get_handoff', 'submit_delivery'];
    const prompt = [
      '你在 QJH DevHub 明确配置的独立合成任务上工作。读取当前授权交接后按其修订、范围、纠偏和验收条件工作。',
      `先调用 get_handoff，projectId=${handoff.projectId}，handoffId=${handoff.id}。`,
      '调用 MCP 时原样使用交接中的任务编号、修订和输入摘要。方向汇报只写当前做法、简明理由和下一步。禁止自行验收和发布。',
      ...extra,
    ].join('\n');
    const args = ['exec', '--ignore-user-config', '--ephemeral', '--json', '--color', 'never', '--cd', repository,
      '-c', 'approval_policy="never"', '-c', 'model_reasoning_effort="low"', '--disable', 'shell_snapshot',
      ...(repair ? permissionArgs() : ['--sandbox', 'read-only', '--disable', 'shell_tool']),
      '--output-schema', receiptSchema,
      '-c', `mcp_servers.devhub.command=${tomlPath(process.execPath)}`,
      '-c', `mcp_servers.devhub.args=[${tomlPath(mcp)}]`,
      '-c', 'mcp_servers.devhub.env_vars=["DEVHUB_MCP_TOKEN","DEVHUB_PORT"]',
      '-c', `mcp_servers.devhub.enabled_tools=${JSON.stringify(tools)}`,
      '-c', 'mcp_servers.devhub.required=true', '-c', 'mcp_servers.devhub.startup_timeout_sec=20', prompt];
    const jobName = `DevHub.Codex.${randomUUID()}`;
    const currentReceipt = async () => {
      const receipt = await findPersistedReceipt(repair);
      return receipt?.summary === reportSummary && receipt.artifact?.kind === 'git_commit' && sha.test(receipt.artifact.commit) ? receipt : null;
    };
    await onStep({ phase: 'launching', jobName, codexStage: stage });
    const result = await runProcess(processOptions(codexExecutable, args, signal, {
      env: activeEnv(grant), timeoutMs: 180_000, jobName, findPersistedReceipt: currentReceipt,
      onSpawn: (pid) => onStep({ phase: 'running', pid, processStartedAt: new Date().toISOString() }),
    }));
    await onStep({ phase: 'verifying' });
    return readManagedCli(result, repair, await currentReceipt());
  }

  async function execute({ run, handoff, grant, signal, onStep, findDelivery, findPersistedReceipt }) {
    requireThat(run?.plan && typeof findDelivery === 'function' && typeof onStep === 'function'
      && objectId.test(run.reportId ?? '') && run.handoffId === handoff.id && run.revision === handoff.revision,
    '当前受管运行与交接不匹配。');
    signal?.throwIfAborted();
    await onStep({ phase: 'preflight' });
    const plan = await planFor(handoff, { signal });
    requireThat(isDeepStrictEqual(plan, run.plan), '已批准的受管规则发生变化。');
    const before = await state(plan, signal);
    const existing = await findDelivery(handoff.id, run.reportId);
    if (run.attempt === 1) {
      requireThat(!existing && before.head === plan.baseline && !before.changes.length,
        '首次运行前工作区或交付已变更，请核对后恢复。');
    }
    const reconciled = Boolean(existing || before.head !== plan.baseline);
    const commitSubject = `DevHub managed result ${run.reportId}`;
    let exit = null;
    const returnReceipt = [
      `仅调用一次 submit_delivery。schemaVersion=1，reportId=${run.reportId}，artifact.kind=git_commit，artifact.commit 填实际完整 Git SHA。`,
      `summary 必须原样：${reportSummary}`,
      '收到回执立即结束，最终只返回包含实际 deliveryId 字段的 JSON。工具报错时停止，不提交其他报告。',
    ];
    if (!reconciled) {
      await git(['config', '--local', 'core.hooksPath', allowNoHooks], signal);
      await git(['config', '--local', 'commit.gpgSign', 'false'], signal);
      await git(['config', '--local', 'user.name', 'DevHub managed Codex'], signal);
      await git(['config', '--local', 'user.email', 'devhub-local@example.invalid'], signal);
      exit = await invoke({ stage: 'repair', handoff, grant, signal, onStep, findPersistedReceipt, extra: [
        `只允许修改以下受管文件：${plan.files.join('、')}。`,
        `先用 report_direction 告知本次做法，reportId=${run.reportId}-direction-${run.attempt}。`,
        plan.fixedTests ? '修改获准的源文件。固定验收测试仅供读取和运行。' : '直接修复源文件，保留已有回归并按要求补充。',
        '不要安装软件、推送、发布或修改 Git 配置。',
        `使用一条独立命令运行 node --test --test-reporter=tap ${plan.tests.join(' ')}。只有测试通过才继续。`,
        `只暂存获准路径，使用 git add -- ${plan.files.join(' ')}。随后单独运行 git commit -m "${commitSubject}"，再运行 git rev-parse HEAD。`,
        ...returnReceipt,
      ] });
    }
    await checkRepository(signal);
    const artifact = await verifiedCommit(plan, commitSubject, signal);
    await verifyFixedTests(plan, signal);
    const check = await test(plan, signal);
    const checked = await verifiedCommit(plan, commitSubject, signal);
    requireThat(checked.commit === artifact.commit, '复跑期间候选提交发生变化。请核对后重新执行。');
    await verifyFixedTests(plan, signal);
    if (plan.fixedTests) {
      await onStep({ checkResult: { checkId: managedCheckId, commit: artifact.commit, ...check } });
    }
    requireThat(check.status === 'passed', check.reason);
    const { tests } = check;
    if (!existing && !exit) {
      exit = await invoke({ stage: 'report', handoff, grant, signal, onStep, findPersistedReceipt, extra: [
        `修复已提交并由受管服务复测。本会话只读交接和回传。实际完整 Git SHA 为 ${artifact.commit}。`,
        ...returnReceipt,
      ] });
      const reported = await verifiedCommit(plan, commitSubject, signal);
      requireThat(reported.commit === artifact.commit, '补回传期间候选提交发生变化。');
      await verifyFixedTests(plan, signal);
    }
    const delivery = existing ?? await findDelivery(handoff.id, run.reportId);
    requireThat(delivery?.source === 'agent' && delivery.summary === reportSummary && delivery.artifact?.kind === 'git_commit'
      && delivery.artifact.commit === artifact.commit && (!exit || exit.deliveryId === delivery.id),
    '无法匹配真实回传、独立测试和当前提交。');
    const { deliveryId, ...processExit } = exit ?? {};
    return { ...artifact, deliveryId: delivery.id, tests, checks: [], exit: exit ? processExit : null, reconciled };
  }

  async function verifyStopped(run) {
    if (run.jobName) return (!Number.isSafeInteger(run.pid) || !alive(run.pid)) && await isCodexGroupStopped(run.jobName);
    if (['launching', 'running'].includes(run.phase)) return Number.isSafeInteger(run.pid) && !alive(run.pid);
    return !Number.isSafeInteger(run.pid) || !alive(run.pid);
  }

  return { available: enabled, inspect, execute, verifyStopped };
}
