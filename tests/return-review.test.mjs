import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAttachmentStore } from '../src/attachments.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { manualHandoffInstructions } from '../web/src/handoff-view.js';

test('a correction shares only explicitly selected evidence and constraints with its current scoped session', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'devhub-return-review-'));
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, attachmentStore: createAttachmentStore(directory), ownerCode: 'synthetic-return', runWorker: false });
  t.after(async () => {
    await app.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const host = '127.0.0.1:4180';
  const headers = { host, origin: 'http://' + host, 'x-devhub-request': '1' };
  const login = await app.inject({ method: 'POST', url: '/api/session', headers, payload: { code: 'synthetic-return' } });
  headers.cookie = login.headers['set-cookie'].split(';')[0];
  const post = async (url, payload, status) => {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json().result;
  };
  const act = (action, payload, status = 200) => post('/api/actions/' + action, payload, status);
  const project = await act('project.create', { name: '合成账单' });
  const task = await act('task.create', { projectId: project.id, title: '调整预览', criteria: ['保留旧账'] });
  const first = await act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  const second = (await act('task.correct', {
    id: task.id, expectedRevision: first.revision, previousHandoffId: first.id, direction: '保留旧账\n只改 A 表头',
  })).handoff;
  const oldGrant = await act('grant.create', { handoffId: second.id });
  const { candidateId } = await act('delivery.receive', {
    projectId: project.id, taskId: task.id, handoffId: second.id, revision: second.revision, inputDigest: second.inputDigest,
    reportId: 'synthetic-return-1', summary: '合成候选', artifact: { kind: 'build_digest', label: 'sample.txt', sha256: 'a'.repeat(64) },
  });
  const evidence = await act('evidence.add', { candidateId, criterion: '保留旧账', result: 'fail', notes: '第二笔旧账丢失' });
  const attach = (name) => post('/api/evidence/' + evidence.id + '/attachments', {
    filename: name, contentType: 'text/plain', base64: Buffer.from(name).toString('base64'),
  }, 201);
  const shared = await attach('share.txt');
  const privateFile = await attach('private.txt');
  const returned = await act('candidate.decide', { id: candidateId, decision: 'return', reason: '请看失败证据' });
  const correction = { id: task.id, expectedRevision: second.revision, previousHandoffId: second.id, direction: '处理旧账丢失' };
  await act('task.correct', { ...correction, retainedConstraints: ['不是上一轮要求'] }, 400);
  const { handoff } = await act('task.correct', { ...correction, retainedConstraints: ['保留旧账'], reviewAttachmentIds: [shared.id] });
  assert.deepEqual(handoff.correction.retainedConstraints, ['保留旧账']);
  const review = handoff.correction.returnedReview;
  assert.equal(review.candidateId, candidateId);
  assert.equal(review.decisionId, returned.decisions[0].id);
  assert.equal(review.failedChecks[0].evidenceId, evidence.id);
  assert.deepEqual(review.attachments.map(file => file.id), [shared.id]);
  const instructions = manualHandoffInstructions(handoff);
  assert.match(instructions, /明确沿用的要求\n- 保留旧账/);
  assert.match(instructions, /第二笔旧账丢失/);
  assert.doesNotMatch(instructions, /private\.txt|只改 A 表头/);
  const grant = await act('grant.create', { handoffId: handoff.id });
  const download = (version, token, id) => app.inject({
    method: 'GET', url: `/api/agent/projects/${project.id}/handoffs/${version.id}/review-attachments/${id}`,
    headers: { host, authorization: 'Bearer ' + token },
  });
  assert.equal((await download(second, oldGrant.token, shared.id)).statusCode, 409);
  assert.equal((await download(handoff, grant.token, privateFile.id)).statusCode, 404);
  const response = await download(handoff, grant.token, shared.id);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(Buffer.from(response.json().base64, 'base64').toString(), 'share.txt');
});
