import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { configuredLocalModel, createRunner } from './agents.mjs';
import { attachmentDisposition, createAttachmentStore, MAX_ATTACHMENT_BODY_BYTES } from './attachments.mjs';
import { canReplaceCodexRun, interruptCodexRuns, invalidateCodexContinuations } from './codex-jobs.mjs';
import { createCodexExecutor } from './codex-runner.mjs';
import { createCodexWorker } from './codex-worker.mjs';
import { applyAction, attachEvidence, authorizeGrant, fail, findRow, fixedEqual, observeHandoffRead, safeState } from './core.mjs';
import { seedDemo } from './demo.mjs';
import { checkDeliveryFields } from './delivery-json.mjs';
import { previewFeatureImport } from './features.mjs';
import { planningContext } from './planning.mjs';
import { verifyPrerequisiteFiles } from './project-checks.mjs';
import { createStore, exportBackup } from './store.mjs';

const base = fileURLToPath(new URL('..', import.meta.url));
const assets = resolve(base, 'dist', 'web');
const agentDeliveries = '/api/agent/projects/:projectId/handoffs/:handoffId/deliveries';
const featureImportActions = ['feature.previewImport', 'feature.import'];
const checkedJsonRoutes = new Set([agentDeliveries, ...featureImportActions.map(action => `/api/actions/${action}`)]);
const originalJson = Symbol('original JSON source');

export function createApp({ store, attachmentStore, port = 4180, ownerCode, runnerSettings = {}, codexExecutor, runWorker = true, onError = () => {} }) {
  const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 131_072 });
  const jsonParser = app.getDefaultJsonParser(app.initialConfig.onProtoPoisoning, app.initialConfig.onConstructorPoisoning);
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (['delivery.submit', 'delivery.receive'].includes(request.params.action) || checkedJsonRoutes.has(request.routeOptions.url)) {
      request[originalJson] = body;
    }
    jsonParser(request, body, done);
  });
  const canonicalHost = `127.0.0.1:${port}`;
  const canonicalOrigin = `http://${canonicalHost}`;
  const sessionCookie = `devhub_session_${port}=`;
  const tokenSessions = new Map();
  let codeExpiresAt = Date.now() + 15 * 60_000;
  const model = configuredLocalModel(runnerSettings);
  let loginAttempts = [];
  let code = ownerCode;

  const runner = createRunner({
    read: () => store.read(),
    apply: (action, data) => store.mutate((state) => applyAction(state, action, data, { name: 'worker' }, { model })),
    ...runnerSettings, onError: (message) => onError(new Error(message)),
  });
  const codex = createCodexWorker({ store, executor: codexExecutor, verifiedFiles, onError });
  const clientState = (state) => safeState(state, Boolean(model), codex.enabled);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (request.headers.host !== canonicalHost) fail(403, '请通过本机 QJH DevHub 地址访问。');
    if (request.headers.origin && request.headers.origin !== canonicalOrigin) fail(403, '此来源未获授权。');
  });

  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) onError(error);
    reply.code(status).send({
      error: status >= 500 ? '本机服务操作失败，请查看终端。' : error.message,
      ...(status < 500 && error.publicCode && { code: error.publicCode }),
    });
  });

  function checkWrite(request) {
    if (request.headers['x-devhub-request'] !== '1' || request.headers.origin !== canonicalOrigin) fail(403, '请从 QJH DevHub 本机页面提交。');
  }

  function owner(request) {
    const session = request.headers.cookie?.split(';').map((value) => value.trim()).find((value) => value.startsWith(sessionCookie))?.slice(sessionCookie.length);
    if (!session || (tokenSessions.get(session) ?? 0) < Date.now()) {
      if (session) tokenSessions.delete(session);
      fail(401, '请先登录本机工作区。');
    }
    return session;
  }

  const bearer = (request) => request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];

  function authorizeHandoff(state, request) {
    const grant = authorizeGrant(state, bearer(request));
    if (grant.projectId !== request.params.projectId || grant.handoffId !== request.params.handoffId) fail(404, '这条记录不存在或不可访问。');
    return grant;
  }

  async function verifiedFiles(state, candidateId) {
    const files = new Set();
    for (const file of state.attachments.filter((item) => item.candidateId === candidateId)) {
      try { await attachmentStore?.read(file); if (attachmentStore) files.add(file.id); }
      catch (error) { if (error.statusCode && error.statusCode < 500) continue; throw error; }
    }
    return files;
  }

  app.get('/healthz', async () => {
    await store.read();
    return { app: 'devhub', status: 'ok' };
  });

  app.post('/api/session', async (request, reply) => {
    checkWrite(request);
    loginAttempts = loginAttempts.filter((time) => Date.now() - time < 60_000);
    if (loginAttempts.length >= 12) fail(429, '尝试过多，请一分钟后再试。');
    loginAttempts.push(Date.now());
    if (!code || Date.now() > codeExpiresAt || !fixedEqual(request.body?.code, code)) fail(401, '登录码无效、已使用或已过期。');
    code = null;
    const session = randomBytes(32).toString('hex');
    tokenSessions.set(session, Date.now() + 12 * 3600_000);
    reply.header('Set-Cookie', `${sessionCookie}${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`);
    return { ok: true };
  });
  app.post('/api/logout', async (request, reply) => {
    checkWrite(request);
    tokenSessions.delete(owner(request));
    reply.header('Set-Cookie', `${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    return { ok: true };
  });
  app.get('/api/state', async (request) => {
    owner(request);
    return clientState(await store.read());
  });
  app.get('/api/backup', async (request, reply) => {
    owner(request);
    const state = await store.read();
    if (state.attachments.length && !attachmentStore) fail(409, '此实例未配置附件存储，无法导出完整备份。');
    const files = [];
    for (const file of state.attachments) {
      try { files.push({ id: file.id, base64: await attachmentStore.archive(file) }); }
      catch (error) { if (error.statusCode && error.statusCode < 500) fail(409, `附件 ${file.filename} 缺失或未通过校验，备份未生成。`); throw error; }
    }
    reply.header('Content-Disposition', 'attachment; filename="devhub.backup.json"');
    return exportBackup(state, files);
  });
  app.get('/api/projects/:projectId/memory', async (request) => {
    owner(request);
    const state = await store.read();
    const project = findRow(state.projects, request.params.projectId);
    const query = request.query.query ?? '';
    if (typeof query !== 'string' || query.length > 100) fail(400, '搜索词最多 100 字。');
    const word = query.trim().toLowerCase();
    return state.memory.filter((entry) => entry.projectId === project.id &&
      [entry.title, entry.notes, entry.source].some((value) => value.toLowerCase().includes(word))).slice(-50).reverse();
  });
  app.post('/api/evidence/:evidenceId/attachments', { bodyLimit: MAX_ATTACHMENT_BODY_BYTES }, async (request, reply) => {
    checkWrite(request);
    owner(request);
    if (!attachmentStore) fail(409, '此实例未配置附件存储。');
    const evidenceId = request.params.evidenceId;
    findRow((await store.read()).evidence, evidenceId);
    const staged = await attachmentStore.stage(request.body);
    try {
      const { result: mutation, state } = await store.mutate((snapshot) => {
        const result = attachEvidence(snapshot, evidenceId, staged);
        return { result, invalidated: invalidateCodexContinuations(snapshot) };
      });
      const { result, invalidated } = mutation;
      for (const runId of invalidated) codex.cancel(runId);
      return reply.code(201).send({ result, state: clientState(state) });
    } catch (error) {
      await attachmentStore.discard(staged.id).catch(onError);
      throw error;
    }
  });
  app.get('/api/attachments/:id', async (request, reply) => {
    owner(request);
    if (!attachmentStore) fail(404, '附件不可访问。');
    const file = findRow((await store.read()).attachments, request.params.id);
    const data = await attachmentStore.read(file);
    return reply.type(file.contentType === 'text/plain' ? 'text/plain; charset=utf-8' : file.contentType)
      .header('Content-Disposition', attachmentDisposition(file)).send(data);
  });
  const authorizeOwnerWrite = async (request) => {
    checkWrite(request);
    owner(request);
  };
  app.post('/api/actions/:action', { onRequest: authorizeOwnerWrite }, (request) => ownerAction(request.params.action, request));
  for (const action of featureImportActions) {
    app.post(`/api/actions/${action}`, { onRequest: authorizeOwnerWrite, bodyLimit: 4 * 1024 * 1024 },
      (request) => ownerAction(action, request));
  }
  async function ownerAction(action, request) {
    if (request[originalJson]) checkDeliveryFields(request[originalJson]);
    if (action === 'feature.previewImport') {
      if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) fail(400, '清单无效。');
      return { result: previewFeatureImport(await store.read(), request.body) };
    }
    let stopped;
    if (['codex.resume', 'codex.releaseStopped'].includes(action)) {
      const previous = findRow((await store.read()).codexRuns, request.body?.id);
      if (['queued', 'running', 'cancelling'].includes(previous.status)) fail(409, '运行尚未停止。');
      if (!await codex.verifyStopped(previous)) fail(409, '目前无法确认旧 Codex 进程已停止。');
      stopped = { stoppedVerified: true, verifiedAttempt: previous.attempt, verifiedStatus: previous.status };
    }
    const { result: mutation, state } = await store.mutate(async (snapshot) => {
      let verifiedAttachmentIds;
      if (action === 'candidate.verify' || (action === 'candidate.decide' && request.body?.decision === 'accept')) {
        verifiedAttachmentIds = await verifiedFiles(snapshot, request.body?.id);
      }
      if (action === 'codex.start') {
        const task = snapshot.tasks.find((item) => item.id === request.body?.taskId && item.revision === request.body?.expectedRevision);
        const prior = task && snapshot.codexRuns.findLast((item) => item.taskId === task.id && item.revision === task.revision);
        if (prior && canReplaceCodexRun(snapshot, prior)) {
          await verifyPrerequisiteFiles(snapshot, planningContext(snapshot, task)?.dependencyCandidates, verifiedFiles);
        }
      }
      const result = applyAction(snapshot, action, request.body, { name: 'owner' }, {
        model, verifiedAttachmentIds, codexEnabled: codex.enabled, ...stopped,
      });
      return { result, invalidated: invalidateCodexContinuations(snapshot) };
    });
    const { result, invalidated } = mutation;
    for (const runId of invalidated) codex.cancel(runId);
    if (action === 'run.cancel') runner.cancel(result.id);
    if (action === 'codex.cancel') codex.cancel(result.id);
    if (['task.confirm', 'task.correct', 'task.setFeature', 'engagement.change'].includes(action)) {
      for (const run of state.runs.filter((item) => item.status === 'stale')) runner.cancel(run.id);
      for (const run of state.codexRuns.filter((item) => item.status === 'stale')) codex.cancel(run.id);
    }
    if (runWorker && ['run.approve', 'run.resume'].includes(action)) void runner.tick().catch(onError);
    if (runWorker && ['codex.start', 'codex.resume', 'codex.releaseStopped', 'candidate.decide'].includes(action)) void codex.tick().catch(onError);
    const view = clientState(state);
    const exposed = action.startsWith('codex.') ? view.codexRuns.find((item) => item.id === result.id) : result;
    return { result: exposed, state: view };
  }

  app.get('/api/agent/projects', async (request) => {
    const state = await store.read();
    const grant = authorizeGrant(state, bearer(request));
    const project = findRow(state.projects, grant.projectId);
    return [{ id: project.id, name: project.name }];
  });
  app.get('/api/agent/projects/:projectId/handoffs/:handoffId', async (request) => {
    const { result } = await store.mutate((state) => observeHandoffRead(state, authorizeHandoff(state, request)));
    return result;
  });
  app.post(agentDeliveries, async (request) => {
    const { result } = await store.mutate((state) => {
      const grant = authorizeHandoff(state, request);
      if (request[originalJson]) checkDeliveryFields(request[originalJson]);
      return applyAction(state, 'delivery.submit', request.body, { name: 'agent', id: grant.id, handoffId: grant.handoffId, reportId: grant.reportId });
    });
    return { deliveryId: result.id, status: result.status, duplicate: result.duplicate ?? false };
  });
  app.post('/api/agent/projects/:projectId/handoffs/:handoffId/direction', async (request) => {
    const { result } = await store.mutate((state) => {
      const grant = authorizeHandoff(state, request);
      return applyAction(state, 'direction.report', request.body, { name: 'agent', id: grant.id, handoffId: grant.handoffId });
    });
    return { directionId: result.id, duplicate: result.duplicate ?? false };
  });

  app.get('/', async (_, reply) => {
    try { return reply.type('text/html; charset=utf-8').send(await readFile(resolve(assets, 'index.html'))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return reply.code(503).type('text/plain').send('请先运行 npm run build。'); }
  });
  app.get('/assets/:file', async (request, reply) => {
    const file = request.params.file;
    if (!/^[\w.-]+\.(?:js|css|svg|png|woff2)$/.test(file) || file.startsWith('.')) fail(404, '资源不存在。');
    const type = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2' }[file.split('.').pop()];
    try { return reply.type(type).send(await readFile(resolve(assets, 'assets', file))); }
    catch (error) { if (error.code === 'ENOENT') fail(404, '资源不存在。'); throw error; }
  });
  if (runWorker) app.addHook('onListen', async () => {
    await store.mutate(interruptCodexRuns);
    runner.start();
    codex.start();
  });
  app.addHook('onClose', async () => { await Promise.all([runner.stop(), codex.stop()]); });
  // Available only to the interactive process that owns this instance.
  function renewOwnerCode() {
    code = randomBytes(16).toString('hex');
    codeExpiresAt = Date.now() + 15 * 60_000;
    return code;
  }
  return { app, runner, codex, renewOwnerCode };
}

async function runMain() {
  const port = Number(process.env.DEVHUB_PORT || 4180);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口无效。');
  const selected = process.argv.includes('--demo');
  const directory = process.env.DEVHUB_DATA || resolve(base, '.devhub', selected ? 'demo' : 'local');
  const databaseUrl = selected ? undefined : process.env.DEVHUB_DATABASE_URL;
  const codexConfig = process.env.DEVHUB_CODEX_CONFIG;
  const codexExecutor = codexConfig ? createCodexExecutor({ ...JSON.parse(await readFile(resolve(codexConfig), 'utf8')), port }) : undefined;
  const recovery = process.env.DEVHUB_RECOVER_DEAD_LOCK ?? (process.platform === 'win32' ? '1' : '0');
  const store = await createStore({ directory, databaseUrl, recoverStaleLock: recovery === '1' });
  const ownerCode = randomBytes(16).toString('hex');
  let app;
  try {
    await store.mutate((state) => {
      if (selected) seedDemo(state);
      for (const item of state.runs.filter((entry) => entry.status === 'running')) {
        item.status = 'interrupted';
        if (item.mode === 'ollama') item.capacityUnconfirmed = true;
        item.reason = '服务已重启，请核对正在进行的模型调用。';
        delete item.attemptToken;
      }
    });
    const database = databaseUrl && new URL(databaseUrl);
    const filesPath = database ? resolve(directory, `postgres-${database.pathname.slice(1)}-${database.port || '5432'}`, 'attachments') : join(directory, 'attachments');
    let renewOwnerCode;
    ({ app, renewOwnerCode } = createApp({ store, attachmentStore: createAttachmentStore(filesPath), port, ownerCode, codexExecutor, onError: (error) => console.error(error.message), runnerSettings: {
      localOnly: process.env.DEVHUB_OLLAMA_LOCAL === '1', modelName: process.env.DEVHUB_MODEL, modelDigest: process.env.DEVHUB_MODEL_DIGEST,
    } }));
    await app.listen({ host: '127.0.0.1', port });
    console.log(`QJH DevHub · http://127.0.0.1:${port} · ${selected ? '合成数据演示' : '本机工作区'}`);
    console.log(`本次一次性登录码（15 分钟有效）：${ownerCode}`);
    let terminal;
    let stopping;
    const stop = () => stopping ??= (async () => { terminal?.close(); await app.close(); await store.close(); })();
    if (process.stdin.isTTY) {
      terminal = createInterface({ input: process.stdin, output: process.stdout });
      console.log('需要新登录码时，在此窗口直接按 Enter。按 Ctrl+C 关闭工作台。');
      terminal.on('line', (input) => {
        if (input.trim() === '') console.log(`新的一次性登录码（15 分钟有效）：${renewOwnerCode()}`);
      });
      terminal.once('SIGINT', stop);
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    if (app) await app.close().catch(() => {});
    await store.close();
    if (error.code === 'EADDRINUSE') throw new Error(`本机端口 ${port} 已被占用。请关闭自己的旧实例，或设置 DEVHUB_PORT 后重试。`);
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runMain().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
