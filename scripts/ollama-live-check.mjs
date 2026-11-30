import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { configuredLocalModel } from '../src/agents.mjs';
import { seedDemo } from '../src/demo.mjs';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const runnerSettings = {
  localOnly: process.env.DEVHUB_OLLAMA_LOCAL === '1',
  modelName: process.env.DEVHUB_MODEL,
  modelDigest: process.env.DEVHUB_MODEL_DIGEST,
};
const model = configuredLocalModel(runnerSettings);
const port = Number(process.env.DEVHUB_QA_PORT ?? 4214);
assert.ok(model, '请先确认 Ollama 云功能已关闭并设置 DEVHUB_OLLAMA_LOCAL、DEVHUB_MODEL、DEVHUB_MODEL_DIGEST。');
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== 11434, '请指定独立的本机验收端口。');

const origin = `http://127.0.0.1:${port}`;
const ownerCode = randomUUID();
const headers = { 'content-type': 'application/json', origin, 'x-devhub-request': '1' };
const receipt = { startedAt: new Date().toISOString(), model, scope: 'synthetic settings.json', result: 'fail' };
let store;
let app;

async function ollama(path) {
  const response = await fetch(`http://127.0.0.1:11434${path}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, `Ollama ${path}`);
  return response.json();
}

async function devhub(path, body, expectedStatus = 200) {
  const response = await fetch(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  assert.equal(response.status, expectedStatus, `${path}: ${data.error ?? 'unexpected response'}`);
  return { data, response };
}

const action = async (name, body, expectedStatus) => (await devhub(`/api/actions/${name}`, body, expectedStatus)).data;
const snapshot = async () => (await devhub('/api/state')).data;

async function waitForRun(id) {
  const deadline = Date.now() + 245_000;
  while (Date.now() < deadline) {
    const run = (await snapshot()).runs.find((row) => row.id === id);
    if (['succeeded', 'failed', 'interrupted', 'cancelled', 'stale', 'expired'].includes(run?.status)) return run;
    await setTimeout(1000);
  }
  throw new Error('等待 QJH DevHub 运行结束超时。');
}

try {
  receipt.ollamaVersion = (await ollama('/api/version')).version;
  const installed = (await ollama('/api/tags')).models.find((row) => row.name === model.name &&
    typeof row.digest === 'string' && row.digest.toLowerCase().replace(/^sha256:/, '') === model.digest);
  assert.equal(installed?.details?.format, 'gguf', '本机 Ollama 必须具有指定标签、摘要和 GGUF 格式。');
  store = await createStore({ directory: 'memory://' });
  await store.mutate(seedDemo);
  ({ app } = createApp({ store, ownerCode, port, runnerSettings }));
  await app.listen({ host: '127.0.0.1', port });
  const login = await devhub('/api/session', { code: ownerCode });
  headers.cookie = login.response.headers.get('set-cookie').split(';')[0];

  const initial = await snapshot();
  const task = initial.tasks.find((row) => row.fixture);
  const preview = (await action('run.create', { taskId: task.id, mode: 'ollama' })).result;
  receipt.runId = preview.id;
  receipt.handoffDigest = preview.handoffDigest;
  assert.equal(preview.status, 'awaiting_approval');
  await setTimeout(750);
  const pending = (await snapshot()).runs.find(({ id }) => id === preview.id);
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.steps.length, 0);
  receipt.preApprovalNoSteps = true;
  await action('run.approve', { id: preview.id });

  const run = await waitForRun(preview.id);
  receipt.runStatus = run.status;
  receipt.steps = run.steps;
  assert.equal(run.status, 'succeeded', run.reason);
  assert.deepEqual(run.steps.map((step) => step.role), ['builder', 'reviewer']);
  const delivery = (await snapshot()).deliveries.find(({ id }) => id === run.deliveryId);
  assert.equal(delivery.source, 'local_agent_claim');
  assert.equal(delivery.sourceIdentity, run.id);
  receipt.deliveryId = delivery.id;
  receipt.artifact = delivery.artifact;
  const { result: candidate } = await action('candidate.create', { deliveryId: delivery.id });
  assert.equal(candidate.status, 'pending');
  assert.equal(candidate.gate.status, 'insufficient');
  await action('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: candidate.gate.digest, reason: 'Synthetic pre-evidence check' }, 409);
  receipt.preEvidenceRejected = true;
  const checked = await action('candidate.check', { id: candidate.id });
  receipt.evidence = checked.state.evidence.filter(({ candidateId }) => candidateId === candidate.id);
  assert.equal(checked.result.gate.status, 'ready', '合成设置未通过确定性验证，请人工复查模型产物。');
  const accepted = await action('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: checked.result.gate.digest,
    reason: '仅合成验收，验证本机 Owner 端点及证据门槛。' });
  assert.equal(accepted.result.status, 'accepted');
  receipt.decision = accepted.result.decisions.at(-1);
  receipt.result = 'pass';
} catch (error) {
  receipt.reason = error.message;
  process.exitCode = 1;
} finally {
  await app?.close();
  await store?.close();
  receipt.endedAt = new Date().toISOString();
  console.log(JSON.stringify(receipt, null, 2));
}
