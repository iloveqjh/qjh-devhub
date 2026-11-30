import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction } from '../src/core.mjs';
import { parseManualDelivery } from '../src/delivery-json.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

test('manual JSON reports check decoded field names per object and point to the editable line', () => {
  const valid = { rows: [{ label: '甲' }, { label: '乙' }], summary: 'JSON 示例 {"label": "文字"}', nested: { summary: '独立字段' } };
  assert.deepEqual(parseManualDelivery('\x60\x60\x60json\n' + JSON.stringify(valid) + '\n\x60\x60\x60'), valid);
  const edited = '\x60\x60\x60json\r\n{\r\n  "rows": [{"label": "甲",\r\n            "\\u006cabel": "合成"}]\r\n}\r\n\x60\x60\x60';
  assert.throws(() => parseManualDelivery(edited), { statusCode: 400, message: /第 4 行、第 13 列的字段 "label" 重复/ });
  assert.throws(() => parseManualDelivery('{"summary"'), /读不到交付报告/);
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
  const agentUrl = '/api/agent/projects/' + handoff.projectId + '/handoffs/' + handoff.id + '/deliveries';
  const report = { projectId: handoff.projectId, taskId: handoff.taskId, handoffId: handoff.id, revision: handoff.revision,
    inputDigest: handoff.inputDigest, reportId: 'synthetic-fields-1', summary: '已核对合成数据' };
  const corrected = JSON.stringify(report);
  const draft = corrected.replace('"summary":', '"summary":"草稿",\n  "summary":');
  const post = (url, headers, payload) => app.inject({ method: 'POST', url, headers, payload });
  const before = await store.read();
  for (const [url, headers] of [[ownerUrl, ownerHeaders], [agentUrl, agentHeaders]]) {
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
});
