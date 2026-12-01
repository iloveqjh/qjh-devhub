import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAction } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const timeoutMs = 120_000;
const owner = { name: 'owner' };
const host = '127.0.0.1';
const testCriterion = 'The two synthetic bills have distinct transaction IDs';
const testScope = 'Only inspect the reconciliation example';
const mcpScript = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url));

function availablePort() {
  return new Promise((ok, fail) => {
    const socket = createServer();
    socket.once('error', fail);
    socket.listen({ host, port: 0 }, () => {
      const { port } = socket.address();
      socket.close((error) => error ? fail(error) : ok(port));
    });
  });
}

function childEnvironment(grant, port) {
  const env = {};
  const exclusions = /^(?:NO_PROXY|DEVHUB_MCP_TOKEN|DEVHUB_PORT|CODEX_(?:APP_.*|THREAD_ID|TOOL_CALL_ID|SESSION_ID|INTERNAL_ORIGINATOR_OVERRIDE))$/i;
  for (const [key, value] of Object.entries(process.env)) if (!exclusions.test(key)) env[key] = value;
  const previousNoProxy = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'no_proxy')?.[1];
  const noProxy = previousNoProxy?.trim() === '*' ? '*' : [host, 'localhost', '::1', previousNoProxy].filter(Boolean).join(',');
  env.NO_PROXY = noProxy;
  if (process.platform !== 'win32') env.no_proxy = noProxy;
  env.DEVHUB_MCP_TOKEN = grant.token;
  env.DEVHUB_PORT = String(port);
  return env;
}

function revokedReadStatus({ handoff, grant, port }) {
  return new Promise((ok, fail) => {
    const query = request({ hostname: host, port, agent: false, signal: AbortSignal.timeout(5_000),
      path: `/api/agent/projects/${handoff.projectId}/handoffs/${handoff.id}`,
      headers: { authorization: `Bearer ${grant.token}` },
    }, (response) => { response.resume(); ok(response.statusCode); });
    query.once('error', fail);
    query.end();
  });
}

function codexArguments(directory, handoff, reportId) {
  const toml = (value) => JSON.stringify(value);
  const path = (value) => toml(value.replaceAll('\\', '/'));
  return [
    'exec', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--ephemeral', '--json',
    '--sandbox', 'read-only', '--color', 'never', '--disable', 'shell_tool', '--cd', directory,
    '-c', 'approval_policy="never"', '-c', `mcp_servers.devhub.command=${path(process.execPath)}`,
    '-c', `mcp_servers.devhub.args=[${path(mcpScript)}]`,
    '-c', 'mcp_servers.devhub.env_vars=["DEVHUB_MCP_TOKEN","DEVHUB_PORT"]',
    '-c', 'mcp_servers.devhub.enabled_tools=["get_handoff","submit_delivery"]',
    '-c', 'mcp_servers.devhub.required=true', '-c', 'mcp_servers.devhub.startup_timeout_sec=20',
    `This is a synthetic DevHub MCP smoke test. Only use DevHub MCP tools. Call get_handoff first for projectId ${handoff.projectId} and handoffId ${handoff.id}. Use the exact projectId, handoffId (reply.id), taskId, revision and inputDigest from that reply in submit_delivery. Set schemaVersion to 1 and reportId to ${reportId}. This is a read-only connection check without a code artifact. Omit artifact. In the summary quote the exact acceptance criterion and the exact workBoundary.workScope from the handoff. Wait for the receipt and return its delivery ID. Do not run shell commands or write files.`,
  ];
}

function runCodex(executable, args, directory, env) {
  return new Promise((ok) => {
    const child = spawn(executable, args, { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const events = new Set();
    const tools = [];
    let output = '';
    let errors = '';
    let timedOut = false;
    let interrupted = false;
    let spawnError = null;
    const stop = () => { interrupted = true; child.kill(); };
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    child.stdout.setEncoding('utf8').on('data', (part) => {
      const lines = (output + part).split('\n');
      output = lines.pop().slice(-1_000_000);
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (typeof event.type === 'string') events.add(event.type);
          if (event.type === 'item.completed' && event.item?.type === 'mcp_tool_call' && event.item.server === 'devhub') {
            tools.push({ tool: event.item.tool, status: event.item.status, error: Boolean(event.item.error) });
          }
          if (/failed|error/i.test(event.type)) errors = `${errors}\n${line}`.slice(-30_000);
        } catch { /* Do not expose subprocess output or credentials. */ }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (part) => { errors = `${errors}${part}`.slice(-30_000); });
    child.once('error', (error) => { spawnError = error.code ?? 'spawn_failed'; });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      const signals = [
        ['model_connection', /stream disconnect|connection.*closed|reset by peer|stream ended|error sending request/i],
        ['authorization', /401 Unauthorized|not authenticated|403 Forbidden|not authorized/i],
        ['mcp_startup', /MCP (?:server|client).*(?:failed|error)|Failed to start MCP/i],
        ['configuration', /invalid value|unknown feature|unknown flag|not a valid|unexpected argument/i],
      ].filter(([, expression]) => expression.test(errors)).map(([name]) => name);
      ok({ exitCode, timedOut, interrupted, spawnError, events: [...events], tools, signals });
    });
  });
}

async function checkLive(directory, port) {
  const reportId = `codex-live-${randomUUID()}`;
  const dataPath = resolve(directory, 'store');
  const store = await createStore({ directory: dataPath });
  const { app } = createApp({ store, port, ownerCode: '', runWorker: false });
  let grantId;
  let result;
  const traffic = [];
  app.addHook('onResponse', async ({ url, method }, reply) => {
    if (url.startsWith('/api/agent/')) traffic.push({ method, http: reply.statusCode, kind: url.endsWith('/deliveries') ? 'delivery' : 'handoff' });
  });
  try {
    const { result: setup } = await store.mutate((state) => {
      const project = applyAction(state, 'project.create', { name: 'Synthetic Bill Organizer', structureMode: 'modular' }, owner);
      const feature = applyAction(state, 'feature.create', { projectId: project.id, kind: 'feature', name: 'Bill reconciliation' }, owner);
      const task = applyAction(state, 'task.create', { projectId: project.id, featureId: feature.id, title: 'Read the synthetic bill reconciliation requirements',
        criteria: [testCriterion], workScope: testScope }, owner);
      applyAction(state, 'task.confirm', { id: task.id, expectedRevision: 1 }, owner);
      const handoff = applyAction(state, 'handoff.create', { taskId: task.id }, owner);
      const grant = applyAction(state, 'grant.create', { handoffId: handoff.id }, owner);
      return { handoff, grant };
    });
    grantId = setup.grant.id;
    await app.listen({ host, port });
    const localExe = process.env.DEVHUB_CODEX_EXECUTABLE;
    if (localExe && !isAbsolute(localExe)) throw new Error('DEVHUB_CODEX_EXECUTABLE 必须是绝对路径。');
    const executable = localExe || (process.platform === 'win32' ? 'codex.exe' : 'codex');
    const env = childEnvironment(setup.grant, port);
    const cli = await runCodex(executable, codexArguments(directory, setup.handoff, reportId), directory, env);
    const codexTraffic = traffic.slice();
    const delivery = (await store.read()).deliveries.find((entry) => entry.reportId === reportId);
    await store.mutate((state) => applyAction(state, 'grant.revoke', { id: grantId }, owner));
    const revokedHttp = await revokedReadStatus({ ...setup, port });
    result = {
      checkedAt: new Date().toISOString(), synthetic: true, provider: 'codex-default',
      proxyConfigured: Object.keys(env).some((key) => /^(?:https?|all)_proxy$/i.test(key) && Boolean(env[key])),
      ...cli, codexTraffic, revokedHttp,
      delivery: delivery ? { id: delivery.id, reportId: delivery.reportId, state: delivery.status, source: delivery.source,
        artifactKind: delivery.artifact?.kind, inputDigest: setup.handoff.inputDigest,
        criterionMatched: delivery.summary.includes(testCriterion), scopeMatched: delivery.summary.includes(testScope) } : null,
    };
  } finally {
    if (grantId) await store.mutate((state) => applyAction(state, 'grant.revoke', { id: grantId }, owner)).catch(() => {});
    try { await app.close(); }
    finally { await store.close(); }
  }
  const reopened = await createStore({ directory: dataPath });
  try {
    result.persistedAfterReopen = (await reopened.read()).deliveries.some((entry) =>
      entry.id === result.delivery?.id && entry.reportId === reportId && entry.status === 'review_pending');
  } finally { await reopened.close(); }
  const completedTools = new Set(result.tools.filter((tool) => tool.status === 'completed' && !tool.error).map((tool) => tool.tool));
  result.pass = result.exitCode === 0 && !result.timedOut && !result.interrupted && completedTools.has('get_handoff') &&
    completedTools.has('submit_delivery') && result.delivery?.source === 'agent' && result.delivery.criterionMatched && result.delivery.scopeMatched &&
    result.delivery.artifactKind === undefined &&
    result.persistedAfterReopen && result.revokedHttp === 401 &&
    result.codexTraffic.some(({ method, http }) => method === 'GET' && http === 200) &&
    result.codexTraffic.some(({ method, http }) => method === 'POST' && http === 200);
  return result;
}

let scratch;
try {
  const temp = await realpath(tmpdir());
  scratch = await mkdtemp(resolve(temp, 'devhub-codex-live-'));
  const checked = await realpath(scratch);
  if (dirname(checked) !== temp || !checked.startsWith(resolve(temp, 'devhub-codex-live-'))) throw new Error('无法校验临时目录。');
  const receipt = await checkLive(checked, await availablePort());
  await rm(checked, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  scratch = null;
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.pass) process.exitCode = 1;
} catch (error) {
  if (scratch) {
    try {
      const temp = await realpath(tmpdir());
      const checked = await realpath(scratch);
      if (dirname(checked) === temp && checked.startsWith(resolve(temp, 'devhub-codex-live-'))) {
        await rm(checked, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    } catch { /* Preserve a nonzero exit status; a locked directory may need manual cleanup. */ }
  }
  console.error(`本机 Codex 验收无法完成（${error.code ?? error.name}）。请核对 Node、Codex、端口和临时目录。`);
  process.exitCode = 1;
}
