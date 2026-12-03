import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAction } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

test('owner workspace can load diagnosis for just the task being viewed', async (context) => {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'diagnosis-views', runWorker: false });
  context.after(async () => {
    await app.close();
    await store.close();
  });
  const { result: handoffs } = await store.mutate(state => {
    const act = (name, data, actor = { name: 'owner' }) => applyAction(state, name, data, actor);
    const project = act('project.create', { name: '合成视图' });
    return ['任务甲', '任务乙'].map((title, index) => {
      const task = act('task.create', { projectId: project.id, title, criteria: ['留存一份记录'] });
      const handoff = act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
      const round = act('task.diagnosis.set', { taskId: task.id, handoffId: handoff.id,
        expectedRevision: task.revision, expectedRoundId: null, enabled: true });
      const report = { projectId: project.id, taskId: task.id, handoffId: handoff.id, revision: task.revision, inputDigest: handoff.inputDigest,
        approach: '核对合成记录', reason: title, nextAction: '保留对应任务的记录' };
      const actor = { name: 'agent', handoffId: handoff.id };
      act('direction.report', { ...report, reportId: 'normal-' + index }, actor);
      act('direction.report', { ...report, reportId: 'diagnosis-' + index, diagnosis: { roundId: round.id, outcome: 'investigating' } }, actor);
      return handoff;
    });
  });
  const host = '127.0.0.1:4180';
  const headers = { host, origin: 'http://' + host, 'x-devhub-request': '1' };
  const login = await app.inject({ method: 'POST', url: '/api/session', headers, payload: { code: 'diagnosis-views' } });
  headers.cookie = login.headers['set-cookie'].split(';')[0];
  const stateAt = (select, tag) => app.inject({
    url: '/api/state' + (select === undefined ? '' : '?diagnosisTask=' + encodeURIComponent(select)),
    headers: { ...headers, ...(tag && { 'if-none-match': tag }) },
  });
  const full = await stateAt();
  assert.equal(full.json().directionReports.length, 4);
  assert.equal(full.json().workflow.tasks.filter(task => task.diagnosis).length, 2);
  const overview = await stateAt('', full.headers.etag);
  assert.equal(overview.statusCode, 200);
  assert.equal(overview.json().directionReports.length, 2);
  assert.equal(overview.json().workflow.tasks.filter(task => task.diagnosis).length, 0);
  const selected = await stateAt(handoffs[0].taskId, overview.headers.etag);
  assert.equal(selected.statusCode, 200);
  assert.equal(selected.json().directionReports.length, 2);
  assert.equal(selected.json().workflow.tasks.find(task => task.taskId === handoffs[0].taskId).diagnosis.reports[0].reason, '任务甲');
  assert.equal(selected.json().workflow.tasks.find(task => task.taskId === handoffs[1].taskId).diagnosis, undefined);
  assert.equal((await stateAt(handoffs[0].taskId, selected.headers.etag)).statusCode, 304);
  const another = await stateAt(handoffs[1].taskId, selected.headers.etag);
  assert.equal(another.statusCode, 200);
  assert.equal(another.json().workflow.tasks.find(task => task.taskId === handoffs[1].taskId).diagnosis.reports[0].reason, '任务乙');
  assert.equal((await stateAt(undefined, another.headers.etag)).statusCode, 200);
  const affected = await app.inject({ method: 'POST', url: '/api/actions/task.rename?diagnosisTask=' + handoffs[1].taskId,
    headers, payload: { id: handoffs[1].taskId, expectedRevision: handoffs[1].revision, title: '更新任务乙' } });
  assert.equal(affected.statusCode, 200);
  assert.equal(affected.json().state.workflow.tasks.filter(task => task.diagnosis).length, 1);
  const rejected = await app.inject({ method: 'POST', url: '/api/actions/task.rename?diagnosisTask=bad%20id',
    headers, payload: { id: handoffs[1].taskId, expectedRevision: handoffs[1].revision, title: '错误请求不应保存' } });
  assert.equal(rejected.statusCode, 400);
  assert.equal((await store.read()).tasks.find(task => task.id === handoffs[1].taskId).title, '更新任务乙');
});
