import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { applyAction } from '../src/core.mjs';
import { parseManualDelivery } from '../src/delivery-json.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { localFileDelivery, manualHandoffInstructions, manualReportInstructions } from '../web/src/handoff-view.js';

test('manual JSON reports check decoded field names per object and point to the editable line', () => {
  const valid = { rows: [{ label: '甲' }, { label: '乙' }], summary: 'JSON 示例 {"label": "文字"}', nested: { summary: '独立字段' } };
  assert.deepEqual(parseManualDelivery('\x60\x60\x60json\n' + JSON.stringify(valid) + '\n\x60\x60\x60'), valid);
  const wrapped = '\x60\x60\x60json\n' + JSON.stringify(valid) + '\n\x60\x60\x60';
  assert.deepEqual(parseManualDelivery('说明\n\n' + wrapped + '\n\n补充信息'), valid);
  assert.throws(() => parseManualDelivery(wrapped + '\n\n' + wrapped), /找到多份 JSON/);
  const untagged = wrapped.replace('\x60\x60\x60json', '\x60\x60\x60');
  assert.deepEqual(parseManualDelivery('说明\r\n' + untagged + '\r\n结束'), valid);
  assert.throws(() => parseManualDelivery(untagged + '\n\n' + wrapped), /找到多份 JSON/);
  const edited = '\x60\x60\x60json\r\n{\r\n  "rows": [{"label": "甲",\r\n            "\\u006cabel": "合成"}]\r\n}\r\n\x60\x60\x60';
  assert.throws(() => parseManualDelivery(edited), { statusCode: 400, message: /第 4 行、第 13 列的字段 "label" 重复/ });
  assert.throws(() => parseManualDelivery('说明\r\n' + edited), { statusCode: 400, message: /第 5 行、第 13 列的字段 "label" 重复/ });
  assert.throws(() => parseManualDelivery('已做好，见附件。'), /没有找到交付报告.*添加成品文件/);
});

test('owner and agent reject ambiguous reports without writing and accept the corrected submission once', async (t) => {
  const host = '127.0.0.1:4180';
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'synthetic-fields', runWorker: false });
  t.after(async () => { await app.close(); await store.close(); });
  const { result: { handoff, grant } } = await store.mutate(state => {
    const owner = (action, data) => applyAction(state, action, data, { name: 'owner' });
    const { taskId } = owner('onboarding.openExample', {});
    const handoff = owner('handoff.create', { taskId });
    return { handoff, grant: owner('grant.create', { handoffId: handoff.id }) };
  });
  const baseHeaders = { host, 'content-type': 'application/json; charset=utf-8' };
  const writeHeaders = { ...baseHeaders, origin: 'http://' + host, 'x-devhub-request': '1' };
  const login = await app.inject({ method: 'POST', url: '/api/session', headers: writeHeaders, payload: { code: 'synthetic-fields' } });
  assert.equal(login.statusCode, 200);
  const ownerHeaders = { ...writeHeaders, cookie: login.headers['set-cookie'].split(';')[0] };
  const agentHeaders = { ...baseHeaders, authorization: 'Bearer ' + grant.token };
  const ownerUrl = '/api/actions/delivery.submit';
  const receiveUrl = '/api/actions/delivery.receive';
  const agentUrl = '/api/agent/projects/' + handoff.projectId + '/handoffs/' + handoff.id + '/deliveries';
  const report = { projectId: handoff.projectId, taskId: handoff.taskId, handoffId: handoff.id, revision: handoff.revision,
    inputDigest: handoff.inputDigest, reportId: 'synthetic-fields-1', summary: '已核对合成数据' };
  const corrected = JSON.stringify(report);
  const draft = corrected.replace('"summary":', '"summary":"草稿",\n  "summary":');
  const post = (url, headers, payload) => app.inject({ method: 'POST', url, headers, payload });
  const before = await store.read();
  for (const [url, headers] of [[ownerUrl, ownerHeaders], [receiveUrl, ownerHeaders], [agentUrl, agentHeaders]]) {
    const reply = await post(url, headers, draft);
    assert.equal(reply.statusCode, 400);
    assert.match(reply.json().error, /第 2 行、第 3 列的字段 "summary" 重复/);
  }
  assert.equal((await post(ownerUrl, writeHeaders, draft)).statusCode, 401);
  assert.equal((await post(agentUrl, baseHeaders, draft)).statusCode, 401);
  assert.deepEqual(await store.read(), before);
  const saved = await post(agentUrl, agentHeaders, corrected);
  assert.equal(saved.statusCode, 200, saved.body);
  const replay = await post(ownerUrl, ownerHeaders, corrected);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().result.duplicate, true);
  assert.equal((await store.read()).deliveries.length, 1);
  const editedReport = { ...report, summary: '另存更正内容' };
  const conflict = await post(receiveUrl, ownerHeaders, editedReport);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'report_id_conflict');
  const retry = manualHandoffInstructions(handoff, undefined, 'new-report-fixture');
  const template = parseManualDelivery(retry.slice(retry.lastIndexOf('\n{') + 1));
  assert.equal(template.reportId, 'new-report-fixture');
  assert.equal(template.handoffId, report.handoffId);
  assert.equal(template.inputDigest, report.inputDigest);
  const formatOnly = manualReportInstructions({
    ...handoff, selectedContext: [{ title: '合成内部记录', notes: 'SYN-PRIVATE-42' }],
    correction: { revision: handoff.revision, priorProgress: { summary: 'SYN-PRIOR-RESULT' } },
  });
  assert.doesNotMatch(formatOnly, /SYN-PRIVATE-42|SYN-PRIOR-RESULT/);
  const resend = parseManualDelivery(formatOnly.slice(formatOnly.lastIndexOf('\n{') + 1));
  assert.equal(resend.handoffId, handoff.id);
  assert.equal(resend.revision, handoff.revision);
  assert.equal(resend.inputDigest, handoff.inputDigest);
  const repaired = { ...template, summary: editedReport.summary };
  assert.equal((await post(receiveUrl, ownerHeaders, repaired)).statusCode, 200);
  assert.equal((await post(receiveUrl, ownerHeaders, repaired)).json().result.duplicate, true);
  assert.equal((await store.read()).deliveries.length, 2);
});

test('owner can receive an artifact into review without accepting or replacing the current candidate', async (t) => {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'receive-fixture', runWorker: false });
  t.after(async () => { await app.close(); await store.close(); });
  const host = '127.0.0.1:4180';
  const headers = { host, origin: 'http://' + host, 'x-devhub-request': '1' };
  const login = await app.inject({ method: 'POST', url: '/api/session', headers, payload: { code: 'receive-fixture' } });
  headers.cookie = login.headers['set-cookie'].split(';')[0];
  const act = async (name, payload, status = 200) => {
    const response = await app.inject({ method: 'POST', url: '/api/actions/' + name, headers, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json().result;
  };
  const project = await act('project.create', { name: '手工交付' });
  const task = await act('task.create', { projectId: project.id, title: '检查账单', criteria: [] });
  await act('task.confirm', { id: task.id, expectedRevision: 1 }, 400);
  await act('task.confirm', { id: task.id, expectedRevision: 1, criteria: ['只显示一笔'] });
  const previous = await act('handoff.create', { taskId: task.id });
  const oldReport = { projectId: project.id, taskId: task.id, handoffId: previous.id, revision: 1,
    inputDigest: previous.inputDigest, reportId: 'old-snapshot', summary: '已替代的交接', artifact: { kind: 'git_commit', commit: 'b'.repeat(40) } };
  const oldDelivery = await act('delivery.submit', oldReport);
  const handoff = await act('handoff.create', { taskId: task.id });
  await act('delivery.receive', { ...oldReport, reportId: 'late-old-snapshot' }, 409);
  await act('candidate.create', { deliveryId: oldDelivery.id }, 409);
  const report = { projectId: project.id, taskId: task.id, handoffId: handoff.id, revision: 1,
    inputDigest: handoff.inputDigest, reportId: 'notes-only', summary: '合成手工报告' };
  const progress = await act('delivery.receive', report);
  assert.equal(progress.candidateId, null);
  const instructions = manualHandoffInstructions(handoff, progress.id);
  const supplemental = parseManualDelivery(instructions.slice(instructions.lastIndexOf('\n{') + 1));
  assert.equal(supplemental.reportId, 'supplement-' + progress.id);
  assert.equal(supplemental.inputDigest, report.inputDigest);
  assert.equal(supplemental.revision, report.revision);
  const artifactReport = { ...supplemental, summary: '合成补交', artifact: { kind: 'git_commit', commit: 'a'.repeat(40) } };
  const results = await Promise.all([act('delivery.receive', artifactReport), act('delivery.receive', artifactReport)]);
  assert.equal(results[0].candidateId, results[1].candidateId);
  assert.deepEqual(results.map(item => item.duplicate).sort(), [false, true]);
  const { candidateId } = results[0];
  assert.ok(candidateId);
  const alternate = await act('delivery.receive', { ...artifactReport, reportId: 'alternate',
    artifact: { kind: 'git_commit', commit: 'c'.repeat(40) } });
  assert.equal(alternate.candidateId, null);
  const state = await store.read();
  assert.equal(state.deliveries.length, 4);
  assert.equal(state.candidates.length, 1);
  assert.equal(state.tasks.find(item => item.id === task.id).currentCandidateId, candidateId);
  const candidate = state.candidates.find(item => item.id === candidateId);
  assert.equal(candidate.status, 'pending');
  assert.equal(candidate.gate.status, 'insufficient');
  const entry = await act('evidence.add', { candidateId, criterion: '只显示一笔', result: 'fail', notes: '实际显示两笔' });
  const alternateCandidate = await act('candidate.create', { deliveryId: alternate.id, expectedCandidateId: candidateId });
  assert.equal(alternateCandidate.gate.status, 'insufficient');
  await act('candidate.create', { deliveryId: results[0].id, expectedCandidateId: candidateId }, 409);
  await act('candidate.create', { deliveryId: results[0].id, expectedCandidateId: alternateCandidate.id });
  const restored = await store.read();
  assert.equal(restored.tasks.find(item => item.id === task.id).currentCandidateId, candidateId);
  assert.equal(restored.evidence.find(item => item.id === entry.id).candidateId, candidateId);
  await act('handoff.create', { taskId: task.id }, 409);
  await store.mutate(snapshot => {
    const original = snapshot.handoffs.find(item => item.id === handoff.id);
    snapshot.handoffs.push({ ...original, id: 'synthetic-later-handoff' });
  });
  const view = (await app.inject({ method: 'GET', url: '/api/state', headers })).json().workflow.tasks.find(item => item.taskId === task.id);
  assert.equal(view.candidateId, null);
  assert.equal(view.stage, 'waiting');
  await act('candidate.decide', { id: candidateId, decision: 'accept', reason: '还缺证据', expectedGateDigest: candidate.gate.digest }, 409);
  await act('candidate.create', { deliveryId: alternate.id, expectedCandidateId: candidateId }, 409);
  await act('task.correct', { id: task.id, expectedRevision: 1, previousHandoffId: 'synthetic-later-handoff', direction: '补充复核' });
  await act('delivery.receive', { ...artifactReport, reportId: 'stale-manual' }, 409);
  const after = await store.read();
  assert.equal(after.deliveries.length, 4);
  assert.equal(after.audit.filter(item => item.action === 'delivery.receive' && item.target === results[0].id).length, 1);
});

test('a normal file produces a repeatable current handoff receipt without uploading bytes or evidence', async () => {
  const handoff = { id: 'synthetic-handoff', projectId: 'project', taskId: 'task', revision: 3, inputDigest: 'digest' };
  const body = '合成活动公告，日期与地点齐全';
  const file = new File([body], '活动公告.txt', { type: 'text/plain' });
  const receipt = await localFileDelivery(handoff, file);
  assert.deepEqual(await localFileDelivery(handoff, file), receipt);
  assert.notEqual((await localFileDelivery(handoff, new File([body], '别的文件.txt'))).reportId, receipt.reportId);
  assert.deepEqual(receipt.artifact, { kind: 'build_digest', label: file.name, sha256: createHash('sha256').update(body).digest('hex') });
  assert.equal(receipt.revision, 3);
  assert.equal(JSON.stringify(receipt).includes(body), false);
  await assert.rejects(localFileDelivery(handoff, new File([], file.name)), /非空/);
});
