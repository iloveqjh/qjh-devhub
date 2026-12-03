import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAttachmentStore } from '../src/attachments.mjs';
import { isCodexGroupStopped } from '../src/codex-process-group.mjs';
import { applyAction } from '../src/core.mjs';
import { createIntakeAutoRecovery } from '../src/intake-auto-recovery.mjs';
import { startCodexRoles } from '../src/intake-codex-roles.mjs';
import { createIntakeGitCandidate } from '../src/intake-git-candidate.mjs';
import { createRealIntakeAdapter } from '../src/intake-real-adapter.mjs';
import { loadIntakeRecipe, seedIntakeRecipe } from '../src/intake-recipe.mjs';
import { persistedIntakeTargets } from '../src/intake.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const codebase = fileURLToPath(new URL('..', import.meta.url));
const marker = /^intake-live-[a-z0-9]{6}$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const roleNames = ['executor', 'reviewer'];
const controller = 'devhub-local-controller';
const owner = { name: 'owner' };
const projectType = '合成试验';

async function safeJson(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || await realpath(path) !== path) {
    throw new Error('隔离试点登记文件无效。');
  }
  return JSON.parse(await readFile(path, 'utf8'));
}

async function writeJson(path, value, replace = false) {
  const body = JSON.stringify(value, null, 2) + '\n';
  if (!replace) return writeFile(path, body, { flag: 'wx', mode: 0o600 });
  const temporary = join(dirname(path), randomUUID() + '.tmp');
  try {
    await writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function exactDirectory(directory, create = false) {
  if (create) await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
    throw new Error('隔离试点目录不允许链接到其他位置。');
  }
  return directory;
}

async function liveRecipe(interruptExercise) {
  const name = interruptExercise ? 'interruption-recipe.json' : 'recipe.json';
  const recipe = await loadIntakeRecipe(join(codebase, 'examples', 'intake-real-timetable', name));
  const files = [...recipe.editableFiles, ...recipe.protectedFiles];
  const verify = createHash('sha256').update(JSON.stringify({ ...recipe, templateDirectory: '' }));
  for (const file of files) verify.update(await readFile(join(recipe.templateDirectory, file)));
  return { recipe, fingerprint: verify.digest('hex') };
}

function validateSession(session, fingerprint) {
  if (session.version !== 1 || session.fingerprint !== fingerprint || !Array.isArray(session.generations) ||
      !session.generations.length ||
      session.generations.some(({ id, replaces, threads }, index) => !uuid.test(id) ||
        (index === 0 ? replaces !== null : !uuid.test(replaces)) || !threads || Object.keys(threads).some((role) =>
          !roleNames.includes(role) || !uuid.test(threads[role]?.id)))) {
    throw new Error('隔离试点登记与当前合成验收配置不一致。');
  }
  const ids = session.generations.flatMap(({ id, threads }) => [id, ...Object.values(threads).map((thread) => thread.id)]);
  const replacements = session.generations.slice(1).map(({ replaces }) => replaces);
  if (new Set(ids).size !== ids.length || new Set(replacements).size !== replacements.length) {
    throw new Error('隔离试点的角色、目录或恢复派工重复。');
  }
}

export async function startRealDeliveryPilot({
  directory, port = 4480, ownerCode, fresh = false, viewOnly = false, interruptExercise = false,
  onError = (error) => console.error(error.message), transportFactory = startCodexRoles,
}) {
  if (!Number.isInteger(port) || port < 4480 || port > 4499 || (fresh && viewOnly)) {
    throw new Error('请选择 4480–4499 的空闲隔离端口。');
  }
  const base = await exactDirectory(join(await realpath(codebase), '.devhub'), true);
  if (fresh && directory !== undefined) throw new Error('新试点需要自动分配隔离目录。');
  const requested = directory && resolve(directory);
  if (!fresh && (!requested || dirname(requested) !== base || !marker.test(basename(requested)))) {
    throw new Error('仅可重开当前源码生成的隔离试点目录。');
  }
  const run = fresh ? await mkdtemp(join(base, 'intake-live-')) : await exactDirectory(requested);
  const metadataPath = join(run, 'session.json');
  const metadata = fresh ? { version: 1, port, launcherPid: process.pid, interruptExercise, generations: [] } : await safeJson(metadataPath);
  const { recipe, fingerprint } = await liveRecipe(metadata.interruptExercise === true);
  metadata.fingerprint ??= fingerprint;
  if (!fresh) validateSession(metadata, fingerprint);
  const artifacts = await exactDirectory(join(run, 'candidates'), fresh);
  const evidence = await exactDirectory(join(run, 'evidence'), fresh);
  const processRecords = await exactDirectory(join(run, 'dispatch-processes'), fresh);
  const database = await exactDirectory(join(run, 'workspace'), fresh);
  const attachments = await exactDirectory(join(run, 'attachments'), fresh);
  const transports = new Set();
  const generationRuntime = new Map();
  let store, app;
  let closing;

  function paths(generation) {
    if (!uuid.test(generation.id)) throw new Error('隔离会话目录编号无效。');
    const root = join(run, 'roles-' + generation.id);
    return { root, writer: join(root, 'writer'), reviewer: join(root, 'reviewer'), git: join(root, 'git') };
  }
  const targets = (generation) => ({
    controller, executor: generation.threads.executor?.id, reviewer: generation.threads.reviewer?.id,
  });
  const selectedRecipe = (generation) => generation.replaces ? { ...recipe, initialWriterExercise: null } : recipe;
  const findGeneration = (role, id) => {
    const generation = metadata.generations.find((entry) => entry.threads[role]?.id === id);
    if (!generation) throw new Error('未登记该隔离 Codex 会话。');
    return generation;
  };
  const close = () => closing ??= (async () => {
    try { await app?.close(); }
    finally {
      try { await Promise.allSettled([...transports].map((transport) => transport.close())); }
      finally { await store?.close(); }
    }
  })();

  async function startTransport(generation, lookupOnly) {
    const { writer, reviewer } = paths(generation);
    const handle = transportFactory({
      writerCwd: await exactDirectory(writer), reviewerCwd: await exactDirectory(reviewer),
      threads: generation.threads, lookupOnly, reportError: onError,
    });
    transports.add(handle);
    try {
      await handle.connect();
      if (!lookupOnly) {
        await handle.acquireThreads({ async onThread(role, thread) {
          generation.threads[role] = thread;
          await writeJson(metadataPath, metadata, true);
        } });
      }
      return handle;
    } catch (error) {
      await handle.close();
      transports.delete(handle);
      throw error;
    }
  }

  async function createGeneration(replaces = null) {
    const generation = { id: randomUUID(), replaces, threads: {} };
    const files = paths(generation);
    await exactDirectory(files.root, true);
    await Promise.all([seedIntakeRecipe(recipe, files.writer), seedIntakeRecipe(recipe, files.reviewer)]);
    const commitCandidate = await createIntakeGitCandidate({ directory: files.git, writer: files.writer, recipe, initialize: true });
    metadata.generations.push(generation);
    await writeJson(metadataPath, metadata, !fresh || metadata.generations.length > 1);
    const runtime = { writer: Promise.resolve(startTransport(generation, false)), commitCandidate };
    generationRuntime.set(generation.id, runtime);
    await runtime.writer;
    return generation;
  }

  async function ensureCompleteGeneration(generation) {
    if (roleNames.every((role) => generation.threads[role])) return;
    const runtime = await runtimeFor(generation);
    runtime.writer = startTransport(generation, false);
    await runtime.writer;
  }

  async function runtimeFor(generation) {
    let runtime = generationRuntime.get(generation.id);
    if (!runtime) {
      const files = paths(generation);
      runtime = { commitCandidate: await createIntakeGitCandidate({ directory: files.git, writer: files.writer, recipe }) };
      generationRuntime.set(generation.id, runtime);
    }
    return runtime;
  }

  async function historyFor(generation, runtime) {
    if (runtime.writer && !runtime.writerGone) return runtime.writer;
    return runtime.history ??= startTransport(generation, true).catch((error) => {
      runtime.history = undefined;
      throw error;
    }).then((handle) => {
      const registered = new Set();
      return Object.fromEntries(['lookup', 'observe'].map((operation) => [operation, async (role, options) => {
        if (!registered.has(role)) {
          // Codex may not store a thread before its first turn. Reconcile
          // only the role actually contacted for this dispatch.
          await handle.registerForLookup(role, options);
          registered.add(role);
        }
        return handle[operation](role, options);
      }]));
    });
  }

  async function adapterFor(generation) {
    const runtime = await runtimeFor(generation);
    if (runtime.adapter) return runtime.adapter;
    const files = paths(generation);
    async function inspect(operation, role, message) {
      try { return await (await historyFor(generation, runtime))[operation](role, message); }
      catch (error) {
        runtime.writerGone = true;
        throw error;
      }
    }
    const transport = {
      async send(role, message) {
        runtime.writer ??= startTransport(generation, false);
        const process = await runtime.writer;
        if (!uuid.test(message.dispatchId)) throw new Error('派工编号无效。');
        const journal = join(processRecords, message.dispatchId + '.json');
        const record = { dispatchId: message.dispatchId, threadId: message.target, role,
          jobName: process.jobName, pid: process.pid, codexPid: process.codexPid, startedAt: new Date().toISOString() };
        // Persist job ownership before handing any bytes to the external app-server.
        await writeJson(journal, record);
        const outcome = await process.send(role, message);
        await writeJson(journal, { ...record, turnId: outcome.turnId }, true);
        return outcome;
      },
      async lookup(role, message) {
        if (!uuid.test(message.dispatchId)) return null;
        const journal = join(processRecords, message.dispatchId + '.json');
        let registration;
        const coldWriter = role === 'executor' && (!runtime.writer || runtime.writerGone);
        if (!message.turnId || coldWriter) {
          registration = await safeJson(journal).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (registration?.dispatchId !== message.dispatchId || registration.threadId !== message.target || registration.role !== role) return null;
          if (message.turnId && registration.turnId !== message.turnId) return null;
          if (uuid.test(registration.turnId)) {
            message = { ...message, turnId: registration.turnId };
          }
        }
        const found = await inspect('lookup', role, message);
        if (registration && !message.turnId && found?.threadId === message.target && uuid.test(found.turnId)) {
          // A terminal turn carrying the exact original dispatch marker can restore
          // a lost turn/start acknowledgement. No new turn is sent here.
          await writeJson(journal, { ...registration, turnId: found.turnId }, true);
        }
        if (coldWriter && found?.status === 'completed' && !await isCodexGroupStopped(registration.jobName)) return null;
        return found;
      },
      async observe(role, message) { return inspect('observe', role, message); },
    };
    runtime.adapter = await createRealIntakeAdapter({
      recipe: selectedRecipe(generation), transport, writer: files.writer, reviewer: files.reviewer, artifacts, evidence,
      onError, coldRecovery: true, commitCandidate: runtime.commitCandidate,
    });
    return runtime.adapter;
  }

  try {
    if (fresh) await createGeneration();
    if (!viewOnly && !fresh) {
      // Interrupted launcher initialization may have saved only one role.
      for (const generation of metadata.generations) await ensureCompleteGeneration(generation);
    }
    store = await createStore({ directory: database, recoverStaleLock: true });
    const { result: project } = await store.mutate((state) => {
      if (fresh && state.projects.length === 0) {
        return applyAction(state, 'project.create', { name: recipe.name, type: projectType, description: recipe.goal }, owner);
      }
      const current = state.projects[0];
      if (state.projects.length !== 1 || current.name !== recipe.name || current.type !== projectType) {
        throw new Error('只能打开此试点自己的合成数据库。');
      }
      return current;
    });
    const normalize = (raw) => raw.trim().replace(/[，。！？,.!?]/g, '').replace(/\s/g, '');
    const phrases = [recipe.request.text, ...recipe.request.aliases].map(normalize);
    const config = { ...recipe, projectId: project.id, controllerId: controller, targets: targets(metadata.generations[0]),
      reviewEnvironment: 'codex-independent-local-review', matchRequest: (raw) => phrases.includes(normalize(raw)) };
    config.targets = persistedIntakeTargets(await store.read(), config) ?? config.targets;
    const localAck = (dispatch) => ({ status: 'sent', externalRef: dispatch.id,
      receipt: { id: dispatch.id, binding: dispatch.binding, result: { acknowledged: true, protocol: 'devhub_local_controller' } } });
    const adapter = viewOnly ? {} : Object.fromEntries(['send', 'lookup'].map((operation) => [operation, async (dispatch, options) =>
      dispatch.role === 'controller' ? localAck(dispatch)
        : (await adapterFor(findGeneration(dispatch.role, dispatch.target)))[operation](dispatch, options)]));
    const recovery = viewOnly ? undefined : { checkIntervalMs: 3000, async check(dispatch, options) {
      const generation = findGeneration('executor', dispatch.target);
      const runtime = await runtimeFor(generation);
      // History for process-exit proof must come from a fresh read-only
      // connection, never from cached in-progress notifications.
      runtime.writerGone = true;
      const service = createIntakeAutoRecovery({ directory: run, writerDirectory: paths(generation).writer,
        editableFiles: recipe.editableFiles, history: await historyFor(generation, runtime),
        loadProcessEvidence: () => safeJson(join(processRecords, dispatch.id + '.json')),
        async prepareReplacement() {
          let replacement = metadata.generations.find((item) => item.replaces === dispatch.id);
          replacement ??= await createGeneration(dispatch.id);
          await ensureCompleteGeneration(replacement);
          return targets(replacement);
        },
      });
      return service.check(dispatch, options);
    } };
    const created = createApp({ store, port, ownerCode, runWorker: false, onError,
      attachmentStore: createAttachmentStore(attachments), intakeConfig: config, intakeAdapter: adapter,
      intakeRecovery: recovery, intakeReadOnly: viewOnly, runIntakeWorker: !viewOnly });
    app = created.app;
    await app.listen({ host: '127.0.0.1', port });
    return { ...created, close, directory: run, port, store };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  const [mode = '--new', option, overridePort, ...extra] = process.argv.slice(2);
  if (!['--new', '--resume', '--view'].includes(mode) || extra.length ||
      (mode === '--new' && overridePort && overridePort !== '--interrupt-fixture')) {
    throw new Error('用法：--new [端口] [--interrupt-fixture]，或 --resume/--view <隔离目录> [端口]。');
  }
  const fresh = mode === '--new';
  const ownerCode = randomBytes(16).toString('hex');
  const pilot = await startRealDeliveryPilot({ fresh, viewOnly: mode === '--view', directory: fresh ? undefined : option,
    interruptExercise: fresh && overridePort === '--interrupt-fixture',
    port: Number((fresh ? option : overridePort) ?? 4480), ownerCode });
  console.log('隔离数据目录 ' + pilot.directory);
  console.log('http://127.0.0.1:' + pilot.port + '/#intake');
  console.log('一次性登录码（15 分钟有效）：' + ownerCode);
  const terminal = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  terminal?.on('line', (line) => { if (!line.trim()) console.log('新的一次性登录码：' + pilot.renewOwnerCode()); });
  const stop = () => { terminal?.close(); void pilot.close().catch((error) => { console.error(error.message); process.exitCode = 1; }); };
  terminal?.once('SIGINT', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
