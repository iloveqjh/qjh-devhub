import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const script = fileURLToPath(new URL('../src/agent-handoff.mjs', import.meta.url));
const mcpScript = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url));

function cli(args, env = {}, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [script, ...args], {
      env: {
        ...process.env, DEVHUB_MCP_TOKEN: undefined, DEVHUB_PORT: undefined,
        NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '',
        ...env,
      },
      windowsHide: true,
      timeout: 15_000,
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function successful(result) {
  const { code, stdout, stderr } = await result;
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}

async function failed(result, message) {
  const { code, stdout, stderr } = await result;
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, message);
}

async function startTestApp(t) {
  const socket = createSocket();
  const port = await listen(socket);
  await close(socket);
  const store = await createStore({ directory: 'memory://' });
  const ownerCode = 'synthetic-cli-owner';
  const { app } = createApp({ store, ownerCode, port, runWorker: false });
  t.after(async () => {
    await app.close();
    await store.close();
  });
  await app.listen({ host: '127.0.0.1', port });

  const origin = 'http://127.0.0.1:' + port;
  const headers = { origin, 'x-devhub-request': '1', 'content-type': 'application/json' };
  async function post(route, body) {
    const response = await fetch(origin + route, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response;
  }

  const session = await post('/api/session', { code: ownerCode });
  headers.cookie = session.headers.get('set-cookie').split(';')[0];
  async function action(name, body) {
    const response = await post('/api/actions/' + name, body);
    return (await response.json()).result;
  }
  return { app, store, ownerCode, port, action };
}

test('the CLI uses one owner-created synthetic grant and submits only a pending delivery', async (t) => {
  const { app, store, ownerCode, port, action } = await startTestApp(t);
  const project = await action('project.create', { name: '合成交接 CLI 项目' });
  const otherProject = await action('project.create', { name: '另一个合成项目' });
  const task = await action('task.create', { projectId: project.id, title: '核对合成清单', criteria: ['合计五件'] });
  const otherTask = await action('task.create', { projectId: otherProject.id, title: '另一项合成任务', criteria: ['仅用于授权隔离检查'] });
  await action('task.confirm', { id: task.id, expectedRevision: task.revision });
  await action('task.confirm', { id: otherTask.id, expectedRevision: otherTask.revision });
  const handoff = await action('handoff.create', { taskId: task.id });
  const otherHandoff = await action('handoff.create', { taskId: otherTask.id });
  const grant = await action('grant.create', { handoffId: handoff.id });
  const env = { DEVHUB_MCP_TOKEN: grant.token, DEVHUB_PORT: String(port) };

  const initial = await store.read();
  assert.deepEqual(await successful(cli(['check'], env)), [{ id: project.id, name: project.name }]);
  assert.deepEqual(await successful(cli(['check', project.id, handoff.id], env)), {
    status: 'current', projectId: project.id, handoffId: handoff.id, revision: handoff.revision,
  });
  await failed(cli(['check', project.id, otherHandoff.id], env), /当前授权范围内不可用/);
  await failed(cli(['check', otherProject.id, handoff.id], env), /当前授权范围内不可用/);
  await failed(cli(['check', project.id, '../other'], env), /编号无效/);
  await failed(cli(['check', 'http://example.invalid'], env), /用法/);

  const connectionPath = `/api/agent/projects/${project.id}/handoffs/${handoff.id}/check`;
  const agentHeaders = { host: `127.0.0.1:${port}`, authorization: `Bearer ${grant.token}` };
  const malformed = await app.inject({ url: `/api/agent/projects/${project.id}/handoffs/bad.id/check`, headers: agentHeaders });
  assert.equal(malformed.statusCode, 400);
  assert.match(malformed.json().error, /编号无效/);
  const { app: readOnly } = createApp({ store, ownerCode, port, runWorker: false, intakeReadOnly: true });
  try {
    const response = await readOnly.inject({ url: connectionPath, headers: agentHeaders });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, 'agent_handoff_read_only');
  } finally {
    await readOnly.close();
  }
  assert.deepEqual(await store.read(), initial);

  await failed(cli(['read', otherProject.id, otherHandoff.id], env), /当前授权范围内不可用/);
  await failed(cli(['read', project.id, '../other'], env), /编号无效/);
  const snapshot = await successful(cli(['read', project.id, handoff.id], env));
  assert.equal(snapshot.inputDigest, handoff.inputDigest);
  assert.deepEqual(snapshot.criteria, ['合计五件']);

  const artifactBody = 'A01 2\nB02 3\n';
  const artifactName = '合成清单.txt';
  const report = {
    schemaVersion: 1, handoffId: snapshot.id, taskId: snapshot.taskId, projectId: snapshot.projectId,
    revision: snapshot.revision, inputDigest: snapshot.inputDigest, reportId: 'synthetic-cli-1',
    summary: '核对合成清单，合计五件。',
    artifact: { kind: 'build_digest', label: artifactName, sha256: createHash('sha256').update(artifactBody).digest('hex') },
  };
  const body = JSON.stringify(report);
  const submit = value => cli(['submit', '-'], env, JSON.stringify(value));
  await failed(cli(['submit', '-'], env, body.replace('"summary":', '"summary":"重复","summary":')), /重复字段/);
  await failed(cli(['submit', '-'], env, ' '.repeat(128 * 1024 + 1)), /大小上限/);
  await failed(submit({ ...report, revision: snapshot.revision + 1 }), /修订号或输入摘要不匹配/);
  await failed(submit({
    ...report, projectId: otherProject.id, taskId: otherTask.id,
    handoffId: otherHandoff.id, inputDigest: otherHandoff.inputDigest,
  }), /当前授权范围内不可用/);
  await failed(submit({ ...report, summary: grant.token }), /包含当前授权令牌/);

  const directory = await mkdtemp(join(tmpdir(), 'devhub-cli-test-'));
  const filename = join(directory, '合成交付报告.json');
  const artifactPath = join(directory, artifactName);
  t.after(async () => {
    await unlink(filename);
    await unlink(artifactPath);
    await rmdir(directory);
  });
  await writeFile(artifactPath, artifactBody, 'utf8');
  await writeFile(filename, '\ufeff' + body, 'utf8');
  const receipt = await successful(cli(['submit', filename], env));
  assert.deepEqual(receipt, { deliveryId: receipt.deliveryId, status: 'review_pending', duplicate: false });
  assert.ok(receipt.deliveryId);
  assert.deepEqual(await successful(submit(report)), { ...receipt, duplicate: true });
  await failed(submit({ ...report, summary: '修改后的合成清单' }), /报告 ID 已登记其他内容/);

  const saved = await store.read();
  assert.equal(saved.deliveries.length, 1);
  assert.equal(saved.deliveries[0].source, 'agent');
  assert.equal(saved.deliveries[0].sourceIdentity, grant.id);
  assert.equal(saved.candidates.length, 0);
  assert.equal(saved.audit.filter(row => row.action === 'handoff.read' && row.actorId === grant.id).length, 1);

  await action('handoff.create', { taskId: task.id });
  await failed(cli(['check', project.id, handoff.id], env), /交接已被替换/);
  await failed(cli(['read', project.id, handoff.id], env), /交接已被替换/);
  await failed(submit(report), /交接已被替换/);
  await action('grant.revoke', { id: grant.id });
  await failed(cli(['check'], env), /本地授权无效/);
  await failed(cli(['check', project.id, handoff.id], env), /本地授权无效/);
  await failed(submit(report), /本地授权无效/);
});

test('CLI and MCP diagnosis use the same scoped receipts and direction report format', async (t) => {
  const { store, port, action } = await startTestApp(t);
  const project = await action('project.create', { name: '合成诊断项目' });
  const task = await action('task.create', { projectId: project.id, title: '核对合成差异', criteria: ['说明差异来源'] });
  await action('task.confirm', { id: task.id, expectedRevision: task.revision });
  const handoff = await action('handoff.create', { taskId: task.id });
  const grant = await action('grant.create', { handoffId: handoff.id });
  const env = { DEVHUB_MCP_TOKEN: grant.token, DEVHUB_PORT: String(port) };
  const scope = { projectId: project.id, handoffId: handoff.id };
  const cliScope = [scope.projectId, scope.handoffId];
  const inactive = { active: false, reports: [], evidence: [], decisions: [] };
  assert.deepEqual(await successful(cli(['diagnosis', ...cliScope], env)), inactive);
  await failed(cli(['diagnosis', project.id, '../other'], env), /编号无效/);
  await failed(cli(['diagnosis', project.id, 'another-handoff'], env), /当前授权范围内不可用/);

  const identity = { ...scope, taskId: task.id, revision: handoff.revision, inputDigest: handoff.inputDigest };
  const send = value => cli(['report-direction', '-'], env, JSON.stringify(value));
  const prior = await successful(send({
    ...identity, reportId: 'before-diagnosis', approach: '先核对清单', reason: '已定位到同一条任务',
    nextAction: '等负责人确认', decision: { question: '继续使用这份清单吗？' },
  }));
  const mode = { taskId: task.id, handoffId: handoff.id, expectedRevision: handoff.revision };
  const { id: roundId } = await action('task.diagnosis.set', { ...mode, expectedRoundId: null, enabled: true });
  const stdio = new Client({ name: 'diagnosis-transport-test', version: '1.0.0' });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [mcpScript], env }));
  t.after(() => stdio.close());
  const call = (name, arguments_) => stdio.callTool({ name, arguments: arguments_ });
  const context = () => call('get_diagnosis_context', scope);
  const snapshot = await call('get_handoff', scope);
  assert.equal(snapshot.isError, undefined, JSON.stringify(snapshot.content));
  const beforeContext = await store.read();
  const active = await successful(cli(['diagnosis', ...cliScope], env));
  assert.deepEqual((await context()).structuredContent, active);
  assert.equal(active.active, true);
  assert.equal(active.round.id, roundId);
  assert.equal(active.round.inputDigest, snapshot.structuredContent.inputDigest);
  assert.deepEqual(active.decisions.map(({ id, status }) => ({ id, status })), [{ id: prior.directionId, status: 'waiting' }]);
  assert.deepEqual(await store.read(), beforeContext);

  const read = active.evidence.find(item => item.kind === 'read');
  assert.ok(read?.id);
  const report = {
    ...identity, reportId: 'diagnosis-test',
    approach: '核对当前交接所列清单', reason: '已读取当前交接', nextAction: '比较合成数据',
    decision: { question: '差异是否允许保留？' },
    diagnosis: { roundId, outcome: 'investigating', evidence: [{ kind: read.kind, id: read.id }] },
  };
  await failed(send(report), /当前交接还在等负责人答复.*diagnosis/);
  await action('direction.answer', { id: prior.directionId, expectedRevision: handoff.revision, answer: '继续核对。' });
  await failed(send({ ...report, revision: handoff.revision + 1 }), /修订号或输入摘要不匹配/);
  await failed(send({ ...report, diagnosis: { ...report.diagnosis, evidence: [{ kind: 'read', id: 'forged-receipt' }] } }), /证据不属于本轮排查/);
  await failed(send({ ...report, diagnosis: { ...report.diagnosis, evidence: [report.diagnosis.evidence[0], report.diagnosis.evidence[0]] } }), /diagnosis 不符合/);
  await failed(cli(['report-direction', '-'], env, JSON.stringify(report).replace('"outcome":', '"outcome":"blocked","outcome":')), /重复字段/);
  await failed(send({ ...report, reason: grant.token }), /包含当前授权令牌/);
  const invalid = await call('report_direction', { ...report, decision: { [grant.token]: '误填的字段名' } });
  assert.equal(invalid.isError, true);
  assert.equal(JSON.stringify(invalid).includes(grant.token), false);

  const receipt = await successful(send(report));
  assert.equal(receipt.duplicate, false);
  assert.deepEqual((await call('report_direction', report)).structuredContent, { ...receipt, duplicate: true });
  await action('direction.answer', { id: receipt.directionId, expectedRevision: handoff.revision, answer: '核实后再决定。' });
  const updated = await context();
  assert.deepEqual(updated.structuredContent.reports.map(item => item.diagnosis), [report.diagnosis]);
  assert.equal(updated.structuredContent.decisions[0].answer.text, '核实后再决定。');

  const resolved = await call('report_direction', {
    ...report, reportId: 'diagnosis-resolved-claim', decision: undefined, diagnosis: { roundId, outcome: 'resolved' },
  });
  assert.equal(resolved.isError, undefined, JSON.stringify(resolved.content));
  const afterClaim = (await context()).structuredContent;
  assert.equal(afterClaim.active, true);
  assert.deepEqual(afterClaim.reports[0].diagnosis, { roundId, outcome: 'resolved', evidence: [] });
  assert.equal((await store.read()).candidates.length, 0);

  const delivery = await call('submit_delivery', {
    ...identity, reportId: 'diagnosis-candidate', summary: '提供合成候选清单',
    artifact: { kind: 'build_digest', label: '合成清单', sha256: createHash('sha256').update('A01 2\nB02 3\n').digest('hex') },
  });
  assert.equal(delivery.isError, undefined, JSON.stringify(delivery.content));
  const candidate = await action('candidate.create', { deliveryId: delivery.structuredContent.deliveryId });
  const observation = { candidateId: candidate.id, criterion: task.criteria[0] };
  const pass = await action('evidence.add', { ...observation, result: 'pass', notes: '初次合成核对通过' });
  const failure = await action('evidence.add', { ...observation, result: 'fail', notes: '当前合成复核发现差异' });
  const withChecks = await successful(cli(['diagnosis', ...cliScope], env));
  assert.deepEqual((await context()).structuredContent, withChecks);
  const checks = withChecks.evidence.filter(item => item.kind === 'check')
    .map(({ id, status, candidateId, relevance }) => ({ id, status, candidateId, relevance }));
  assert.deepEqual(checks, [
    { id: failure.id, status: 'failed', candidateId: candidate.id, relevance: 'current' },
    { id: pass.id, status: 'passed', candidateId: candidate.id, relevance: 'supplemental' },
  ]);

  await action('task.diagnosis.set', { ...mode, expectedRoundId: roundId, enabled: false });
  assert.deepEqual((await context()).structuredContent, inactive);
  await failed(send({ ...report, reportId: 'stale-round-report' }), /深度排查轮次已变化/);
  await action('grant.revoke', { id: grant.id });
  assert.equal((await context()).isError, true);
});

test('the CLI rejects redirects, unrelated responses and reflected credentials', async (t) => {
  await failed(cli(['check']), /设置有效的 DEVHUB_MCP_TOKEN/);
  const token = 'a'.repeat(64);
  await failed(cli(['check'], { DEVHUB_MCP_TOKEN: token, DEVHUB_PORT: 'https://example.invalid' }), /DEVHUB_PORT 必须/);

  const paths = [];
  const responses = [
    { secret: token },
    { app: 'another-local-service', status: 'ok' },
    { status: 'current', projectId: 'p', handoffId: 'other-handoff', revision: 1 },
    { status: 'current', projectId: 'p', handoffId: 'hand-off', revision: 1, criteria: [] },
    { id: 'other-handoff', projectId: 'p', taskId: 'task', revision: 1, inputDigest: 'b'.repeat(64), title: '合成交接', criteria: [] },
    { deliveryId: 'invalid-receipt', status: 'accepted', duplicate: false },
  ];
  const server = createServer((req, res) => {
    paths.push(req.url);
    if (paths.length === 1) {
      res.writeHead(302, { location: '/redirect-destination' }).end();
      return;
    }
    if (paths.length === 6) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'agent_handoff_read_only' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(responses.shift()));
  });
  const port = await listen(server);
  t.after(() => close(server));
  const env = { DEVHUB_MCP_TOKEN: token, DEVHUB_PORT: String(port) };
  await failed(cli(['check'], env), /返回重定向/);
  const reflected = await cli(['check'], env);
  await failed(reflected, /已阻止显示/);
  assert.equal(reflected.stderr.includes(token), false);
  await failed(cli(['check'], env), /内容与请求不符/);
  await failed(cli(['check', 'p', 'hand-off'], env), /内容与请求不符/);
  await failed(cli(['check', 'p', 'hand-off'], env), /内容与请求不符/);
  await failed(cli(['check', 'p', 'hand-off'], env), /处于查看模式/);
  await failed(cli(['read', 'p', 'hand-off'], env), /内容与请求不符/);
  const fake = { projectId: 'p', handoffId: 'hand-off', taskId: 'task', revision: 1, inputDigest: 'b'.repeat(64),
    reportId: 'fixture', summary: '合成报告' };
  await failed(cli(['submit', '-'], env, JSON.stringify(fake)), /内容与请求不符/);
  assert.deepEqual(paths, [
    '/api/agent/projects', '/api/agent/projects', '/api/agent/projects',
    '/api/agent/projects/p/handoffs/hand-off/check', '/api/agent/projects/p/handoffs/hand-off/check',
    '/api/agent/projects/p/handoffs/hand-off/check',
    '/api/agent/projects/p/handoffs/hand-off', '/api/agent/projects/p/handoffs/hand-off/deliveries',
  ]);
});

test('diagnosis validates active handoff scope and withholds reflected credentials', async (t) => {
  const token = 'diagnostic-test-token-64';
  const active = {
    active: true,
    round: {
      id: 'round', projectId: 'project', taskId: 'task', handoffId: 'different-handoff',
      revision: 1, inputDigest: 'd'.repeat(64), openedAt: new Date().toISOString(), closedAt: null,
    },
    reports: [], evidence: [], decisions: [],
  };
  const responses = [
    active,
    { ...active, round: { ...active.round, handoffId: 'handoff' }, leaked: token },
  ];
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(responses.shift()));
  });
  const port = await listen(server);
  t.after(() => close(server));
  const env = { DEVHUB_MCP_TOKEN: token, DEVHUB_PORT: String(port) };
  await failed(cli(['diagnosis', 'project', 'handoff'], env), /排查状态与请求不符/);
  const stdio = new Client({ name: 'diagnosis-response-test', version: '1.0.0' });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [mcpScript], env }));
  t.after(() => stdio.close());
  const result = await stdio.callTool({ name: 'get_diagnosis_context', arguments: { projectId: 'project', handoffId: 'handoff' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /已阻止显示/);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.deepEqual(requests, Array(2).fill('/api/agent/projects/project/handoffs/handoff/diagnosis'));
});
