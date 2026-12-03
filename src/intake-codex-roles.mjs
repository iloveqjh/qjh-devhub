import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isCodexGroupStopped, spawnCodexGroup } from './codex-process-group.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const environment = /^(?:appdata|codex_home|commonappdata|comspec|home|homedrive|homepath|localappdata|path|pathext|processor_architecture|programdata|programfiles(?:\(x86\))?|systemdrive|systemroot|temp|tmp|userdomain|username|userprofile|windir)$/i;
const roleProfiles = { executor: 'qjh_intake_writer', reviewer: 'qjh_intake_reviewer' };
const roleNames = Object.keys(roleProfiles);
const basicItems = new Set(['agentMessage', 'reasoning', 'userMessage', 'plan', 'todoList']);
const terminalStatuses = new Set(['completed', 'failed', 'interrupted']);
const defaultTimeout = 20_000;
const maxCommandOutput = 32_000;
const runFile = promisify(execFile);

export class CodexRoleError extends Error {
  constructor(stage, code, detail = '') {
    super(stage + ': ' + code + (detail ? ' (' + detail + ')' : ''));
    this.code = code;
    this.stage = stage;
  }
}

function configurationErrorDetail(method, message) {
  if (!['thread/start', 'thread/read', 'thread/resume', 'turn/start'].includes(method) || typeof message !== 'string') return '';
  return message.replace(/[A-Z]:[\\/][^\n"'\x60,;]+/gi, '<local-path>')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b(?:sk-|Bearer\s+)[a-z0-9._-]+/gi, '<credential>')
    .replace(/\b[a-z0-9_.=-]{44,}\b/gi, '<identifier>')
    .replace(/[\r\n]+/g, ' ').slice(0, 260);
}

function within(root, path) {
  if (!isAbsolute(path ?? '')) return false;
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function exact(root, path) {
  return isAbsolute(path ?? '') && relative(root, path) === '';
}

function permissionConfiguration() {
  const systemTools = JSON.stringify(dirname(process.execPath));
  return roleNames.flatMap((role) => {
    const access = role === 'executor' ? 'write' : 'read';
    return ['-c', 'permissions.' + roleProfiles[role] + '={extends=":workspace",filesystem={":root"="deny",":minimal"="read",":tmpdir"="deny",":slash_tmp"="deny",' + systemTools + '="read",":workspace_roots"={"."="' + access + '"}},network={enabled=false}}'];
  });
}

function connectRpc(cwd, executable, disabledConnectors = []) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => environment.test(name)));
  const jobName = 'DevHub.Codex.' + randomUUID();
  const args = [
    'app-server', '--listen', 'stdio://',
    '--disable', 'hooks', '--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'apps',
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--disable', 'guardian_native_multi_agent_history',
    '--disable', 'skill_mcp_dependency_install', '--disable', 'skill_search', '--disable', 'shell_snapshot',
    '--enable', 'skip_host_skill_discovery',
    '-c', 'windows.sandbox=mxc', ...permissionConfiguration(),
    '-c', 'default_permissions="' + roleProfiles.reviewer + '"',
    '-c', 'project_doc_max_bytes=0', '-c', 'project_root_markers=[]',
    '-c', 'mcp_servers={}', '-c', 'web_search="disabled"', '-c', 'analytics.enabled=false',
    ...disabledConnectors.flatMap((name) => ['-c', 'mcp_servers.' + name + '.enabled=false']),
    '-c', 'shell_environment_policy.exclude=["DEVHUB_MCP_TOKEN","DEVHUB_PORT","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY"]',
    // Node must not try to resolve the Windows drive root outside the role workspace.
    '-c', 'shell_environment_policy.set.NODE_OPTIONS="--preserve-symlinks --preserve-symlinks-main"',
  ];
  const cli = spawnCodexGroup({ executable, args, cwd, env, jobName, duplex: true });
  const lines = createInterface({ input: cli.stdout, crlfDelay: Infinity });
  const diagnostics = createInterface({ input: cli.stderr, crlfDelay: Infinity });
  let codexPid;
  diagnostics.on('line', (line) => {
    const parsed = /^DEVHUB_JOB_CHILD ([1-9][0-9]*)$/.exec(line);
    if (parsed) codexPid = Number(parsed[1]);
  });
  const requests = new Map();
  const listeners = new Set();
  let nextId = 1;
  let stopped;
  let started = false;
  const awaitingStart = [];

  const write = (message) => {
    const payload = JSON.stringify(message) + '\n';
    if (started) cli.stdin.write(payload);
    else awaitingStart.push(payload);
  };
  cli.once('spawn', () => {
    cli.startCodex();
    started = true;
    for (const payload of awaitingStart.splice(0)) cli.stdin.write(payload);
  });

  function disconnect(code) {
    if (stopped) return;
    stopped = code;
    for (const pending of requests.values()) pending.reject(new CodexRoleError(pending.method, code));
    for (const listener of listeners) listener(null, code);
  }

  cli.on('error', (error) => disconnect(error.code === 'ENOENT' ? 'codex_executable_missing' : 'app_server_process_error'));
  cli.on('exit', (status) => disconnect('app_server_exit_' + (status ?? 'interrupted')));
  cli.stdin.on('error', () => disconnect('app_server_stdin_closed'));
  lines.on('line', (line) => {
    if (line.length > 2 * 1024 * 1024) {
      disconnect('app_server_output_too_large');
      cli.kill();
      return;
    }
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method && message.id !== undefined) {
      write({ id: message.id, error: { code: -32601, message: 'QJH DevHub does not allow interactive tool approval.' } });
      for (const listener of listeners) listener(message, 'unsolicited_server_request');
      return;
    }
    if (message.id !== undefined) {
      const pending = requests.get(message.id);
      if (!pending) return;
      if (message.error) {
        const code = message.error.code;
        const detail = configurationErrorDetail(pending.method, message.error.message);
        pending.reject(new CodexRoleError(pending.method, 'rpc_error_' + (Number.isInteger(code) ? code : 'unknown'), detail));
      } else pending.resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message);
  });

  function rpc(method, params, signal = AbortSignal.timeout(defaultTimeout)) {
    if (stopped) return Promise.reject(new CodexRoleError(method, stopped));
    const id = nextId++;
    let timeout;
    const answer = new Promise((resolve, reject) => {
      timeout = () => reject(new CodexRoleError(method, 'rpc_timeout'));
      requests.set(id, { method, resolve, reject });
      signal.addEventListener('abort', timeout, { once: true });
      if (signal.aborted) timeout();
      else write({ id, method, params });
    });
    return answer.finally(() => {
      requests.delete(id);
      signal.removeEventListener('abort', timeout);
    });
  }

  return {
    rpc, write, listeners, jobName,
    get pid() { return cli.pid; },
    get codexPid() { return codexPid; },
    async forceStop() {
      const pid = cli.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || cli.exitCode !== null || cli.signalCode !== null) {
        throw new CodexRoleError('force_stop', 'owned_app_server_not_running');
      }
      const exited = once(cli, 'exit').catch(() => null);
      cli.kill('SIGKILL');
      const result = await Promise.race([exited, sleep(5000, null, { ref: false })]);
      if (!result) throw new CodexRoleError('force_stop', 'owned_app_server_exit_not_observed');
      return { pid, exitCode: result[0], signal: result[1],
        jobName, treeCommandSucceeded: await isCodexGroupStopped(jobName) };
    },
    async close() {
      if (cli.pid !== undefined && cli.exitCode === null && cli.signalCode === null) {
        const closed = once(cli, 'close').catch(() => {});
        cli.stdin.end();
        await Promise.race([closed, sleep(3000, undefined, { ref: false })]);
        if (cli.exitCode === null && cli.signalCode === null) {
          cli.kill();
          await Promise.race([closed, sleep(3000, undefined, { ref: false })]);
        }
      }
      lines.close();
      diagnostics.close();
    },
  };
}

async function windowsCodexExecutable(value) {
  if (!isAbsolute(value)) {
    if (value !== 'codex.exe') throw new CodexRoleError('initialize', 'absolute_codex_required');
    const where = join(process.env.SystemRoot, 'System32', 'where.exe');
    const { stdout } = await runFile(where, ['codex.exe'], { windowsHide: true, timeout: 4000 });
    value = stdout.split(/\r?\n/).find(isAbsolute);
  }
  if (!value || basename(value).toLowerCase() !== 'codex.exe') throw new CodexRoleError('initialize', 'codex_executable_missing');
  return realpath(value);
}

function hasDispatchMarker(items, dispatchId) {
  const marker = 'QJH-DEVHUB-DISPATCH ' + dispatchId;
  return items.some((item) => item.type === 'userMessage' &&
    (item.clientId === dispatchId || item.content?.some((entry) => entry.type === 'text' && entry.text?.startsWith(marker + '\n'))));
}

function normalizeTurn(items, { dispatchId, threadId, turnId, role, cwd, terminal, allowLive }) {
  const stage = role + '_turn';
  if (!allowLive && !hasDispatchMarker(items, dispatchId)) return null;
  if (terminal.status !== 'completed') {
    const info = terminal.error?.codexErrorInfo;
    const category = typeof info === 'string' ? info : Object.keys(info ?? {})[0];
    return { status: terminal.status, threadId, turnId, body: null, itemId: null, commands: [],
      errorCode: category && /^[a-zA-Z]{1,80}$/.test(category) ? category : 'turn_' + terminal.status };
  }
  const commands = [];
  const changes = [];
  for (const item of items) {
    if (basicItems.has(item.type)) continue;
    if (item.type === 'fileChange' && role === 'executor') {
      if (item.changes?.some((change) => isAbsolute(change.path ?? '') && !within(cwd, change.path))) {
        throw new CodexRoleError(stage, 'file_outside_role_workspace');
      }
      changes.push({ id: item.id, status: item.status, paths: item.changes?.map((change) => change.path) ?? [] });
      continue;
    }
    const inWorkspace = within(cwd, item.cwd);
    if (item.type !== 'commandExecution' || !inWorkspace) {
      const type = /^[a-zA-Z]{1,60}$/.test(item.type) ? item.type : 'unknown';
      throw new CodexRoleError(stage, 'unexpected_tool_or_scope', type + ', workspace=' + inWorkspace);
    }
    commands.push({
      id: item.id, command: item.command, cwd: item.cwd, status: item.status,
      output: String(item.aggregatedOutput ?? '').slice(0, maxCommandOutput), exitCode: item.exitCode ?? null,
    });
  }
  const final = items.findLast((item) => item.type === 'agentMessage');
  let body;
  try { body = JSON.parse(final?.text); } catch { throw new CodexRoleError(stage, 'missing_structured_result'); }
  if (!final?.id || !body || typeof body !== 'object' || Array.isArray(body) || body.dispatchId !== dispatchId) {
    throw new CodexRoleError(stage, 'result_does_not_match_dispatch');
  }
  return { status: terminal.status, threadId, turnId, itemId: final.id, body, commands, changes };
}

export function startCodexRoles({
  writerCwd, reviewerCwd, cwd = writerCwd, threads: knownThreads = {},
  executable = process.platform === 'win32' ? 'codex.exe' : 'codex',
  model = 'gpt-6.2-sol', effort = 'ultra',
  lookupOnly = false,
  reportError = () => {}, onCommand = () => {},
}) {
  const stages = { executor: { cwd: writerCwd }, reviewer: { cwd: reviewerCwd } };
  const active = new Map();
  let client;
  let authenticated = false;
  let codexPath;

  function getStage(role) {
    if (!Object.hasOwn(stages, role)) throw new CodexRoleError('role', 'unknown_role');
    return stages[role];
  }

  async function readTurnItems(threadId, turnId, signal) {
    const items = await client.rpc('thread/items/list', { threadId, turnId, limit: 100 }, signal);
    if (!items?.data || items.nextCursor || items.data.some((entry) => entry.turnId !== turnId)) return null;
    return items.data.map((entry) => entry.item);
  }

  async function verifyStored(threadId, stageCwd, signal) {
    const { thread } = await client.rpc('thread/read', { threadId, includeTurns: false }, signal);
    if (thread?.id !== threadId || !exact(stageCwd, thread.cwd)) {
      throw new CodexRoleError('thread/read', 'thread_outside_registered_workspace');
    }
  }

  async function connectAt(directory, disabledConnectors) {
    client = connectRpc(directory, codexPath, disabledConnectors);
    await client.rpc('initialize', {
      clientInfo: { name: 'qjh_devhub_live_roles', title: 'QJH DevHub Live Roles', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    client.write({ method: 'initialized', params: {} });
    const { account } = await client.rpc('account/read', { refreshToken: false });
    if (account?.type !== 'chatgpt') throw new CodexRoleError('account/read', 'requires_chatgpt_login');
  }

  async function enabledConnectorNames() {
    const names = new Set();
    for (const role of roleNames) {
      const { config } = await client.rpc('config/read', { cwd: getStage(role).cwd, includeLayers: false });
      // Only retain names and enabled flags to disable the inherited definitions in this process.
      for (const [name, server] of Object.entries(config?.mcp_servers ?? {})) {
        if (server.enabled === false) continue;
        if (!/^[a-z0-9_-]{1,100}$/i.test(name)) throw new CodexRoleError('config/read', 'unsafe_connector_identifier');
        names.add(name);
      }
    }
    return [...names];
  }

  function ensureThread(result, role, stageCwd, previous) {
    const id = result?.thread?.id;
    if (!uuid.test(id ?? '') || (previous && previous !== id) || result.modelProvider !== 'openai' ||
        result.approvalPolicy !== 'never' || result.activePermissionProfile?.id !== roleProfiles[role] ||
        !exact(stageCwd, result.thread.cwd) ||
        result.runtimeWorkspaceRoots?.length !== 1 || !exact(stageCwd, result.runtimeWorkspaceRoots[0]) ||
        result.sandbox?.networkAccess === true || result.sandbox?.networkAccess === 'enabled') {
      throw new CodexRoleError('role_thread', 'unexpected_thread_isolation');
    }
    return { id, model: result.model };
  }

  return {
    get pid() { return client?.pid; },
    get codexPid() { return client?.codexPid; },
    get jobName() { return client?.jobName; },
    async connect() {
      if (process.platform !== 'win32') throw new CodexRoleError('initialize', 'windows_mxc_required');
      const [writer, reviewer] = await Promise.all([realpath(writerCwd), realpath(reviewerCwd)]);
      if (!exact(writerCwd, writer) || !exact(reviewerCwd, reviewer) || within(writer, reviewer) || within(reviewer, writer)) {
        throw new CodexRoleError('initialize', 'roles_need_distinct_isolated_directories');
      }
      const ids = roleNames.map((role) => knownThreads[role]?.id ?? knownThreads[role]).filter(Boolean);
      if (ids.some((id) => !uuid.test(id)) || new Set(ids).size !== ids.length) {
        throw new CodexRoleError('initialize', 'invalid_registered_thread_ids');
      }
      const directory = await realpath(cwd);
      codexPath = await windowsCodexExecutable(executable);
      await connectAt(directory);
      const connectors = await enabledConnectorNames();
      if (connectors.length) {
        await client.close();
        await connectAt(directory, connectors);
        if ((await enabledConnectorNames()).length) {
          throw new CodexRoleError('config/read', 'configured_connector_must_be_disabled');
        }
      }
      for (const role of roleNames) {
        const stageCwd = getStage(role).cwd;
        const { data } = await client.rpc('permissionProfile/list', { cwd: stageCwd, limit: 100 });
        if (!data?.some((profile) => profile.id === roleProfiles[role] && profile.allowed === true)) {
          throw new CodexRoleError('permissionProfile/list', 'mxc_role_permissions_unavailable');
        }
      }
      authenticated = true;
    },
    async acquireThreads({ onThread = () => {} } = {}) {
      if (lookupOnly) throw new CodexRoleError('role_thread', 'lookup_only_transport');
      if (!authenticated) throw new CodexRoleError('role_thread', 'connect_before_acquire');
      for (const role of roleNames) {
        const stage = getStage(role);
        if (stage.thread) continue;
        const previous = knownThreads[role]?.id ?? knownThreads[role];
        if (previous) await verifyStored(previous, stage.cwd);
        const settings = {
          cwd: stage.cwd, model, modelProvider: 'openai', approvalPolicy: 'never',
          permissions: roleProfiles[role], runtimeWorkspaceRoots: [stage.cwd],
          baseInstructions: 'You are a QJH DevHub role in an isolated synthetic project.',
          developerInstructions: role === 'executor'
            ? 'Work only within your registered workspace. Follow the specified write scope. Do not delegate or access other workspaces, private data, network, or credentials.'
            : 'You have a separate, read-only candidate snapshot. Run the provided local checks yourself without delegation. Do not access other workspaces, private data, network, or credentials. Do not change the candidate or tests.',
        };
        const result = previous
          ? await client.rpc('thread/resume', { ...settings, threadId: previous, excludeTurns: true })
          : await client.rpc('thread/start', { ...settings, ephemeral: false });
        stage.thread = ensureThread(result, role, stage.cwd, previous);
        if (roleNames.some((other) => other !== role && getStage(other).thread?.id === stage.thread.id)) {
          throw new CodexRoleError('role_thread', 'roles_share_a_thread');
        }
        await onThread(role, stage.thread);
      }
      return Object.fromEntries(roleNames.map((role) => [role, getStage(role).thread]));
    },
    async registerForLookup(role, { signal } = {}) {
      if (!lookupOnly) throw new CodexRoleError('thread/read', 'lookup_only_transport_required');
      if (!authenticated) throw new CodexRoleError('thread/read', 'connect_before_lookup');
      const stage = getStage(role);
      const previous = knownThreads[role]?.id ?? knownThreads[role];
      if (!uuid.test(previous ?? '')) throw new CodexRoleError('thread/read', 'missing_registered_thread');
      await verifyStored(previous, stage.cwd, signal);
      stage.thread = Object.freeze({ id: previous });
      return stage.thread;
    },
    async send(role, { dispatchId, target, instruction, schema, signal }) {
      if (lookupOnly) throw new CodexRoleError('role_turn', 'lookup_only_transport');
      const stage = getStage(role);
      const threadId = stage.thread?.id;
      if (!threadId || (target !== undefined && target !== threadId) || !uuid.test(dispatchId) || active.has(role)) {
        throw new CodexRoleError(role + '_dispatch', 'role_not_ready_or_busy');
      }
      const events = new Map();
      const terminal = new Map();
      const outputs = new Map();
      const earlyCommands = [];
      const current = { dispatchId, turnId: null, status: null, source: null };
      let turnId, resolveResult, rejectResult;
      const completion = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
      void completion.catch(() => {});
      const publishCommand = (params, phase) => {
        const item = params.item;
        if (params.turnId !== turnId || item.type !== 'commandExecution' || !within(stage.cwd, item.cwd)) return;
        const event = { role, dispatchId, threadId, turnId, itemId: item.id, phase,
          command: item.command, cwd: item.cwd, status: item.status, exitCode: item.exitCode ?? null };
        void Promise.resolve().then(() => onCommand(event)).catch(reportError);
      };
      const inspect = () => {
        if (!turnId || !terminal.has(turnId)) return;
        try {
          const items = [...(events.get(turnId)?.values() ?? [])].map((item) => item.type === 'commandExecution' && !item.aggregatedOutput
            ? { ...item, aggregatedOutput: outputs.get(item.id) }
            : item);
          resolveResult(normalizeTurn(items, { dispatchId, threadId, turnId, role, cwd: stage.cwd, terminal: terminal.get(turnId), allowLive: true }));
        } catch (error) { rejectResult(error); }
      };
      const listen = (message, error) => {
        if (error) {
          if (!message || !message.params?.threadId || message.params.threadId === threadId) rejectResult(new CodexRoleError(role + '_turn', error));
          return;
        }
        const params = message.params;
        if (params?.threadId !== threadId) return;
        if (['item/started', 'item/completed'].includes(message.method) &&
            params.item?.type === 'commandExecution' && params.item.id) {
          const phase = message.method === 'item/started' ? 'started' : 'completed';
          if (turnId) publishCommand(params, phase);
          else earlyCommands.push({ params, phase });
        }
        if (message.method === 'item/completed' && params.item?.id) {
          if (!events.has(params.turnId)) events.set(params.turnId, new Map());
          events.get(params.turnId).set(params.item.id, params.item);
        } else if (message.method === 'item/commandExecution/outputDelta' && params.itemId) {
          outputs.set(params.itemId, ((outputs.get(params.itemId) ?? '') + String(params.delta ?? '')).slice(0, maxCommandOutput));
        } else if (message.method === 'turn/completed' && params.turn?.id) {
          terminal.set(params.turn.id, params.turn);
          if (params.turn.id === turnId && terminalStatuses.has(params.turn.status)) {
            current.status = params.turn.status;
            current.source = 'turn/completed';
          }
        }
        inspect();
      };
      active.set(role, current);
      client.listeners.add(listen);
      const timer = setTimeout(() => rejectResult(new CodexRoleError(role + '_turn', 'terminal_turn_timeout')), 240_000);
      const done = completion.finally(() => {
        clearTimeout(timer);
        client.listeners.delete(listen);
        active.delete(role);
      });
      void done.catch(() => {});
      try {
        const { turn } = await client.rpc('turn/start', {
          threadId, effort,
          input: [{ type: 'text', text: 'QJH-DEVHUB-DISPATCH ' + dispatchId + '\n' + instruction, text_elements: [] }],
          outputSchema: schema,
        }, signal);
        if (!uuid.test(turn?.id)) throw new CodexRoleError(role + '_dispatch', 'turn_identifier_missing');
        turnId = turn.id;
        current.turnId = turnId;
        const finished = terminal.get(turnId);
        current.status = finished?.status ?? turn.status;
        current.source = finished ? 'turn/completed' : 'turn/start';
        for (const { params, phase } of earlyCommands) publishCommand(params, phase);
        inspect();
        return { threadId, turnId, done };
      } catch (error) {
        rejectResult(error);
        reportError(error);
        throw error;
      }
    },
    async observe(role, { dispatchId, turnId, target, signal = AbortSignal.timeout(defaultTimeout) }) {
      const threadId = getStage(role).thread?.id;
      if (!threadId || (target !== undefined && target !== threadId) || !uuid.test(dispatchId) || !uuid.test(turnId)) return null;
      const current = active.get(role);
      const identity = { role, dispatchId, threadId, turnId };
      if (current?.dispatchId === dispatchId && current.turnId === turnId &&
          (current.status === 'inProgress' || terminalStatuses.has(current.status))) {
        return { ...identity, status: current.status, source: current.source };
      }
      const turns = await client.rpc('thread/turns/list', { threadId, itemsView: 'notLoaded', limit: 12 }, signal);
      const turn = turns?.data?.find((item) => item.id === turnId);
      if (!turn || (turn.status !== 'inProgress' && !terminalStatuses.has(turn.status))) return null;
      const items = await readTurnItems(threadId, turnId, signal);
      if (!items || !hasDispatchMarker(items, dispatchId)) return null;
      return { ...identity, status: turn.status, source: 'thread/turns/list' };
    },
    async lookup(role, { dispatchId, turnId, target, signal = AbortSignal.timeout(defaultTimeout) }) {
      const stage = getStage(role);
      const threadId = stage.thread?.id;
      if (!threadId || (target !== undefined && target !== threadId) || !uuid.test(dispatchId) || (turnId !== undefined && !uuid.test(turnId))) return null;
      const turns = await client.rpc('thread/turns/list', { threadId, itemsView: 'notLoaded', limit: 12 }, signal);
      const matches = [];
      for (const turn of turns?.data ?? []) {
        if ((turnId && turnId !== turn.id) || !terminalStatuses.has(turn.status)) continue;
        const items = await readTurnItems(threadId, turn.id, signal);
        if (!items) continue;
        const receipt = normalizeTurn(items, {
          dispatchId, threadId, turnId: turn.id, role, cwd: stage.cwd, terminal: turn,
        });
        if (receipt) matches.push(receipt);
      }
      return matches.length === 1 ? matches[0] : null;
    },
    async forceStop() {
      if (!client) throw new CodexRoleError('force_stop', 'owned_app_server_not_running');
      return client.forceStop();
    },
    async close() { await client?.close(); },
  };
}
