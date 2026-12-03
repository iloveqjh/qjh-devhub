import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore, digest, restoreBackup } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';
import { seedDemo } from '../src/demo.mjs';

const origin = 'http://127.0.0.1:4180';
const host = '127.0.0.1:4180';
const code = 'manual-test-local-only';
const writeHeaders = { host, origin, 'x-devhub-request': '1' };
let app;
let runner;
let store;
let cookie;
let backup;

before(async () => {
  store = await createStore({ directory: 'memory://' });
  await store.mutate(seedDemo);
  ({ app, runner } = createApp({ store, ownerCode: code, runWorker: false }));
  const unauthenticated = await app.inject({ method: 'GET', url: '/api/state', headers: { host } });
  assert.equal(unauthenticated.statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/session', headers: writeHeaders, payload: { code } });
  assert.equal(login.statusCode, 200, login.body);
  cookie = login.headers['set-cookie'].split(';')[0];
  assert.equal((await app.inject({ method: 'POST', url: '/api/session', headers: writeHeaders, payload: { code } })).statusCode, 401);
});

after(async () => { await app?.close(); await store?.close(); });

async function action(name, payload, expected = 200) {
  const response = await app.inject({ method: 'POST', url: `/api/actions/${name}`, headers: { ...writeHeaders, cookie }, payload });
  assert.equal(response.statusCode, expected, response.body);
  return response.json();
}

test('same-origin authentication and single user authorization', async () => {
  const wrongOrigin = await app.inject({ method: 'POST', url: '/api/actions/project.create', headers: { ...writeHeaders, origin: 'http://evil.test', cookie }, payload: { name: 'forged' } });
  assert.equal(wrongOrigin.statusCode, 403);
  const noOrigin = await app.inject({ method: 'POST', url: '/api/actions/project.create', headers: { host, cookie }, payload: { name: 'forged' } });
  assert.equal(noOrigin.statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/state', headers: { host: 'other.test', cookie } })).statusCode, 403);
  const workspace = await app.inject({ method: 'GET', url: '/api/state', headers: { host, cookie } });
  assert.equal(workspace.json().intakeEnabled, false);
  const intake = await app.inject({ method: 'GET', url: '/api/intake', headers: { host, cookie } });
  assert.deepEqual(intake.json(), { enabled: false, items: [] });
  await action('intake.submit', { raw: 'This workbench has no enabled pilot' }, 404);
  assert.equal((await store.read()).projects.length, 2);
  await action('run.claim', { id: 'guess' }, 404);
});

test('discovery records failed evidence and performs one concurrent promotion', async () => {
  const { result: idea } = await action('idea.create', { title: 'Synthetic idea', notes: 'Private note', goal: 'learning' });
  const { result: experiment } = await action('experiment.create', { ideaId: idea.id, hypothesis: 'Reduce re-entry', method: 'Synthetic user task', threshold: '2/3' });
  await action('experiment.observe', { id: experiment.id, decision: 'contradict', notes: 'Only 1/3.' });
  let current = (await store.read()).ideas.find((item) => item.id === idea.id);
  ({ result: current } = await action('idea.update', { id: idea.id, expectedRevision: current.revision, status: 'paused' }));
  assert.equal((await store.read()).projects.length, 2);
  ({ result: current } = await action('idea.update', { id: idea.id, expectedRevision: current.revision, status: 'ready' }));
  const request = { id: idea.id, expectedRevision: current.revision, reason: 'Time-boxed prototype', taskTitle: 'Implement one path' };
  const [first, second] = await Promise.all([action('idea.promote', request), action('idea.promote', request)]);
  assert.equal(first.result.projectId, second.result.projectId);
  assert.equal((await store.read()).projects.length, 3);
  await action('idea.promote', { ...request, reason: 'changed' }, 409);
});

test('commercial changes hold only related work and facts remain independent', async () => {
  const { result: opportunity } = await action('opportunity.create', { name: 'Synthetic client work', client: 'Synthetic company', notes: 'private@example.invalid' });
  const { result: ready } = await action('opportunity.update', { id: opportunity.id, expectedRevision: 1, status: 'ready' });
  const request = { id: opportunity.id, expectedRevision: ready.revision, scope: 'Create tickets', criteria: ['User can create tickets'], confirmation: 'Synthetic document', taskTitle: 'Ticket form' };
  const { result: engagement } = await action('engagement.start', request);
  assert.equal((await action('engagement.start', request)).result.id, engagement.id);
  const { result: unaffected } = await action('task.create', { projectId: engagement.projectId, title: 'Unrelated', criteria: ['Boundary reads'] });
  const task = (await store.read()).tasks.find((item) => item.id === engagement.initialTaskId);
  assert.equal(task.description, '');
  await action('task.confirm', { id: task.id, expectedRevision: 1, description: 'Create tickets', criteria: ['User can create tickets'],
    criterionRules: [{ criterion: 'User can create tickets', source: 'owner_observation', environment: 'local', requiresAttachment: true }] });
  const { result: handoff } = await action('handoff.create', { taskId: task.id });
  assert.equal(JSON.stringify(handoff).includes('private@example.invalid'), false);
  const report = createReport(handoff);
  await action('engagement.change', { id: engagement.id, expectedRevision: 1, scope: 'Add assignable tickets', criteria: ['User can assign tickets'], confirmation: 'Synthetic change approval', affectedTaskIds: [task.id] });
  const state = await store.read();
  assert.equal(state.tasks.find((item) => item.id === task.id).scopeHold, true);
  assert.equal(state.tasks.find((item) => item.id === unaffected.id).scopeHold, false);
  await action('delivery.submit', report, 409);
  await action('task.correct', { id: task.id, expectedRevision: 1, direction: 'Must respect scope hold' }, 409);
  await action('task.confirm', { id: task.id, expectedRevision: 1 }, 409);
  await action('task.confirm', { id: task.id, expectedRevision: 1, criteria: ['User can assign tickets'] }, 409);
  await action('task.confirm', { id: task.id, expectedRevision: 1, criteria: ['User can assign tickets'], criterionRules: [] });
  await action('delivery.submit', report, 409);
  await action('engagement.observe', { id: engagement.id, type: 'acceptance', notes: 'Synthetic client acceptance.' });
  await action('engagement.observe', { id: engagement.id, type: 'handover', notes: 'Synthetic documents provided.' });
  const current = (await store.read()).engagements.find((item) => item.id === engagement.id);
  assert.deepEqual(current.observations.map((item) => item.type), ['acceptance', 'handover']);
});

function createReport(handoff) {
  return { handoffId: handoff.id, projectId: handoff.projectId, taskId: handoff.taskId, revision: handoff.revision,
    inputDigest: handoff.inputDigest, reportId: 'synthetic-report', summary: 'Only settings changed.',
    artifact: { path: 'settings.json', content: { showHints: true, theme: 'light' } } };
}

test('file handoff, candidate evidence, revision checking, and actual release observation', async () => {
  const current = await store.read();
  const task = current.tasks.find((item) => item.fixture);
  const { result: handoff } = await action('handoff.create', { taskId: task.id });
  const report = createReport(handoff);
  const { result: delivery } = await action('delivery.submit', report);
  assert.equal((await action('delivery.submit', report)).result.duplicate, true);
  await action('delivery.submit', { ...report, summary: 'Changed' }, 409);
  await action('delivery.submit', { ...report, approved: true }, 400);
  await action('delivery.submit', { ...report, projectId: current.projects.find((item) => item.id !== task.projectId).id }, 404);
  const { result: candidate } = await action('candidate.create', { deliveryId: delivery.id });
  await action('candidate.decide', { id: candidate.id, decision: 'accept', reason: 'Missing evidence' }, 409);
  const { result: checked } = await action('candidate.check', { id: candidate.id });
  assert.equal(checked.gate.status, 'ready');
  await action('candidate.decide', { id: candidate.id, decision: 'accept', reason: 'Stale evidence', expectedGateDigest: 'old' }, 409);
  await action('candidate.decide', { id: candidate.id, decision: 'accept', reason: 'Reviewed test results', expectedGateDigest: checked.gate.digest });
  assert.equal((await store.read()).releases.length, 0);
  await action('release.observe', { candidateId: candidate.id, environment: '演示', notes: 'Synthetic manual trial.' });
  await action('task.confirm', { id: task.id, expectedRevision: task.revision });
  await action('delivery.submit', report, 409);
  await action('candidate.decide', { id: candidate.id, decision: 'accept', reason: 'Outdated' }, 409);
});

test('fixture workflow requires Owner approval, persists two roles, and returns draft', async () => {
  const task = (await store.read()).tasks.find((item) => item.fixture);
  const { result: run } = await action('run.create', { taskId: task.id, mode: 'fixture' });
  await action('run.create', { taskId: task.id, mode: 'ollama' }, 409);
  assert.equal(await runner.tick(), null);
  await action('run.approve', { id: run.id });
  const result = await runner.tick();
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(result.steps.map((item) => item.role), ['builder', 'reviewer']);
  assert.equal((await store.read()).deliveries.find((item) => item.id === result.deliveryId).status, 'review_pending');
});

test('MCP stdio bridge, scoped API, revocation and backup omit credentials', async () => {
  const task = (await store.read()).tasks.find((item) => item.fixture);
  const { result: memory } = await action('memory.add', { projectId: task.projectId, kind: 'note', title: 'Synthetic note', notes: 'Explicitly shared once.', source: 'Synthetic fixture', shareInHandoff: true });
  const { result: handoff } = await action('handoff.create', { taskId: task.id, selectedMemoryIds: [memory.id] });
  const { result: grant } = await action('grant.create', { handoffId: handoff.id });
  const response = await app.inject({ method: 'GET', url: '/api/agent/projects', headers: { host, authorization: `Bearer ${grant.token}` } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().map((item) => item.id), [task.projectId]);
  const other = await app.inject({ method: 'GET', url: `/api/agent/projects/not-the-project/handoffs/${handoff.id}`, headers: { host, authorization: `Bearer ${grant.token}` } });
  assert.equal(other.statusCode, 404);
  const stdio = new Client({ name: 'verification', version: '1.0.0' });
  const dedicated = createApp({ store, ownerCode: '', runWorker: false, port: 45379 }).app;
  await dedicated.listen({ host: '127.0.0.1', port: 45379 });
  try {
    await stdio.connect(new StdioClientTransport({ command: process.execPath, args: ['src/mcp.mjs'], env: { DEVHUB_MCP_TOKEN: grant.token, DEVHUB_PORT: '45379' } }));
    const tools = (await stdio.listTools()).tools.map((item) => item.name).sort();
    assert.deepEqual(tools, ['get_diagnosis_context', 'get_handoff', 'get_owner_decisions', 'get_review_attachment', 'list_projects', 'report_direction', 'submit_delivery']);
    const result = await stdio.callTool({ name: 'get_handoff', arguments: { projectId: task.projectId, handoffId: handoff.id } });
    assert.equal(result.isError, undefined);
    assert.match(JSON.stringify(result.content), new RegExp(handoff.inputDigest));
    const report = { projectId: task.projectId, taskId: task.id, handoffId: handoff.id, revision: handoff.revision, inputDigest: handoff.inputDigest,
      reportId: 'mcp-direction', approach: 'Edit the synthetic setting', reason: 'The fixture already has the toggle', nextAction: 'Check the current setting',
      assumptions: ['Only one synthetic file is involved'], decision: { question: 'Keep the existing fixture?', options: ['Keep', 'Stop'] } };
    const direction = (arguments_) => stdio.callTool({ name: 'report_direction', arguments: arguments_ });
    const posted = await direction(report);
    assert.equal(posted.isError, undefined, JSON.stringify(posted.content));
    assert.deepEqual((await direction(report)).structuredContent, { directionId: posted.structuredContent.directionId, duplicate: true });
    const decisions = () => stdio.callTool({ name: 'get_owner_decisions', arguments: { projectId: task.projectId, handoffId: handoff.id } });
    assert.equal((await decisions()).structuredContent.decisions[0].answer, null);
    await action('direction.answer', { id: posted.structuredContent.directionId, expectedRevision: handoff.revision, answer: 'Keep' });
    assert.equal((await decisions()).structuredContent.decisions[0].answer.text, 'Keep');
    const delivery = () => stdio.callTool({ name: 'submit_delivery', arguments: { ...createReport(handoff), reportId: 'mcp-e2e' } });
    const receipt = await delivery();
    assert.equal(receipt.isError, undefined, JSON.stringify(receipt.content));
    const duplicate = await delivery();
    assert.equal(duplicate.isError, undefined, JSON.stringify(duplicate.content));
    assert.equal(duplicate.structuredContent.deliveryId, receipt.structuredContent.deliveryId);
    assert.equal(duplicate.structuredContent.duplicate, true);
    assert.equal((await store.read()).deliveries.filter(item => item.handoffId === handoff.id && item.reportId === 'mcp-e2e').length, 1);
    const { result: candidate } = await action('candidate.create', { deliveryId: receipt.structuredContent.deliveryId });
    await action('candidate.check', { id: candidate.id });
    const correction = { id: task.id, expectedRevision: task.revision, previousHandoffId: handoff.id, direction: 'Keep the theme unchanged' };
    await action('task.correct', { ...correction, selectedMemoryIds: ['unknown-id'] }, 404);
    const { result: revised } = await action('task.correct', correction);
    assert.equal(revised.handoff.correction.previousHandoffId, handoff.id);
    assert.deepEqual(revised.handoff.selectedContext, []);
    const { inputDigest, ...snapshot } = revised.handoff;
    assert.equal(inputDigest, digest(snapshot));
    assert.equal((await direction({ ...report, reportId: 'stale-direction' })).isError, true);
    await action('grant.revoke', { id: grant.id });
    assert.equal((await delivery()).isError, true);
    assert.equal((await store.read()).evidence.filter((entry) => entry.candidateId === candidate.id).length, 2);
  } finally {
    await stdio.close();
    await dedicated.close();
  }
  backup = (await app.inject({ method: 'GET', url: '/api/backup', headers: { host, cookie } })).json();
  assert.equal(backup.state.grants.length, 0);
  assert.equal(JSON.stringify(backup).includes(grant.token), false);
  assert.equal((await app.inject({ method: 'GET', url: '/api/agent/projects', headers: { host, authorization: `Bearer ${grant.token}` } })).statusCode, 401);
});

test('local disk instance excludes another process and retains records across restart', async () => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'devhub-disk-test-'));
  const directory = join(root, 'instance');
  try {
    const initial = await createStore({ directory });
    try {
      await initial.mutate(seedDemo);
      await assert.rejects(createStore({ directory }), /锁/);
    } finally { await initial.close(); }
    const reopened = await createStore({ directory });
    try { assert.equal((await reopened.read()).projects.length, 2); }
    finally { await reopened.close(); }
  } finally {
    if (dirname(resolve(root)) === parent && root.startsWith(join(parent, 'devhub-disk-test-'))) {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('restore checks digest and recovers project relations without grants', async () => {
  const restored = await createStore({ directory: 'memory://' });
  try {
    await assert.rejects(restored.mutate((state) => restoreBackup(state, { ...backup, sha256: 'bad' })), /摘要/);
    const { result } = await restored.mutate((state) => restoreBackup(state, backup));
    assert.equal(result.grants, 0);
    assert.equal(result.projects, backup.state.projects.length);
    const state = await restored.read();
    assert.equal(state.releases.length, 1);
    assert.equal(state.directionReports.length, 1);
    assert.equal(state.corrections.length, 1);
  } finally { await restored.close(); }
});
