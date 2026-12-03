import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { createCodexExecutor, readManagedTests } from '../src/codex-runner.mjs';
import { applyAction, safeState } from '../src/core.mjs';
import { evaluateEvidence, managedCheckEnvironment, managedCheckId, managedCheckSource } from '../src/project-checks.mjs';
import { emptyState } from '../src/store.mjs';

const baseline = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const blob = 'c'.repeat(40);
const other = 'd'.repeat(40);
const source = 'src/bills.mjs';
const fixed = 'tests/bills.test.mjs';
const technical = '固定 Node 回归全部通过';
const manual = '检查导入样本';
const rule = { criterion: technical, source: managedCheckSource, environment: managedCheckEnvironment };
const tap = ({ passed = 1, failed = 0, skipped = 0 }) => [
  `# tests ${passed + failed + skipped}`, '# suites 0', `# pass ${passed}`, `# fail ${failed}`, '# cancelled 0',
  `# skipped ${skipped}`, '# todo 0', '# duration_ms 12.0', '',
].join('\n');

test('a technical check preserves real failure and skips; bare exit zero proves no tests', () => {
  const result = (stdout, code = 0) => readManagedTests({ stdout, code, naturalExit: true }, [fixed]);
  assert.equal(result('').status, 'not_run');
  assert.equal(result(tap({})).status, 'passed');
  assert.equal(result(tap({ passed: 1, skipped: 1 })).status, 'skipped');
  assert.equal(result(tap({ passed: 0, failed: 1 }), 1).status, 'failed');
  assert.equal(result(tap({ passed: 0 })).status, 'not_run');
});

test('current evidence uses the bound managed receipt and distinguishes old and wrong human observations', () => {
  const candidate = { id: 'rc-2', deliveryId: 'report', digest: 'artifact-digest', revision: 2, taskId: 't', projectId: 'p' };
  const task = { id: 't', projectId: 'p', revision: 2, criteria: [technical, manual], criterionRules: [
    rule, { criterion: manual, environment: 'browser', source: 'owner_observation', requiresAttachment: true },
  ] };
  const observation = { id: 'older', candidateId: 'rc-1', criterion: manual, result: 'pass', source: 'owner_observation', environment: 'browser' };
  const receipt = { id: 'trusted', checkId: managedCheckId, runId: 'run', attempt: 1, source: managedCheckSource,
    environment: managedCheckEnvironment, status: 'passed', commit, reason: '3/3 通过', tests: { passed: 3 } };
  const run = { id: 'run', handoffId: 'handoff', projectId: 'p', taskId: 't', revision: 2, attempt: 1, status: 'succeeded',
    candidateId: candidate.id, deliveryId: 'report', verification: {
      source: managedCheckSource, runId: 'run', deliveryId: 'report', commit, tests: { passed: 3 },
    }, checkResults: [receipt] };
  const state = { candidates: [candidate, { ...candidate, id: 'rc-1', revision: 1 }], codexRuns: [run],
    deliveries: [{ id: 'report', handoffId: 'handoff', taskId: 't', projectId: 'p', revision: 2,
      artifact: { kind: 'git_commit', commit } }], evidence: [observation, {
      ...rule, id: 'spoofed', candidateId: candidate.id, result: 'pass',
    }], attachments: [] };
  const evaluate = (ids) => evaluateEvidence(state, candidate, task, ids);
  assert.deepEqual(evaluate().checks.map(({ status }) => status), ['passed', 'stale']);
  assert.deepEqual(evaluate().missing, [manual]);
  run.attempt = 2;
  assert.equal(evaluate().checks[0].status, 'stale');
  run.attempt = 1;
  run.verification.commit = other;
  assert.equal(evaluate().checks[0].status, 'not_run');
  run.verification.commit = commit;
  run.verification.tests.passed = 1;
  assert.equal(evaluate().checks[0].status, 'not_run');
  run.verification.tests.passed = 3;
  state.evidence.push({ ...observation, id: 'wrong', candidateId: candidate.id, environment: 'other' });
  assert.match(evaluate().checks[1].reason, /来源或环境/);
  state.evidence.push({ ...observation, id: 'current', candidateId: candidate.id });
  assert.match(evaluate().checks[1].reason, /附件/);
  state.attachments.push({ id: 'file', evidenceId: 'current', sha256: 'content-hash' });
  assert.equal(evaluate(new Set()).status, 'insufficient');
  assert.equal(evaluate(new Set(['file'])).status, 'ready');
});

test('replacing a handoff labels its managed check historical while preserving run recovery', () => {
  const state = emptyState();
  const act = (action, data, name = 'owner', options = {}) =>
    applyAction(state, action, data, { name }, { codexEnabled: true, ...options });
  const project = act('project.create', { name: '合成交接与验收' });
  const task = act('task.create', { projectId: project.id, title: '核对复跑', criteria: [technical], baselineRef: baseline });
  act('task.confirm', { id: task.id, expectedRevision: task.revision, criterionRules: [rule] });
  const first = act('handoff.create', { taskId: task.id });
  const beginDiagnosis = (handoff) => act('task.diagnosis.set', { taskId: task.id, handoffId: handoff.id,
    enabled: true, expectedRevision: handoff.revision, expectedRoundId: null });
  const firstRound = beginDiagnosis(first);
  const run = act('codex.start', { taskId: task.id, expectedRevision: task.revision });
  act('codex.claim', { id: run.id }, 'codex_worker');
  const attempt = { id: run.id, attempt: run.attempt };
  act('codex.step', { ...attempt, phase: 'verifying', checkResult: {
    checkId: managedCheckId, commit, status: 'failed', reason: '旧交接的固定检查失败',
  } }, 'codex_worker');
  act('codex.fail', { ...attempt, reason: '固定检查失败' }, 'codex_worker');
  const receipt = run.checkResults[0];
  const view = () => safeState(state, false, true).workflow.tasks[0];
  assert.equal(view().checks[0].status, 'failed');
  assert.equal(view().checks[0].receiptId, receipt.id);
  assert.equal(view().diagnosis.evidence[0].relevance, 'current');

  const second = act('handoff.create', { taskId: task.id });
  const secondRound = beginDiagnosis(second);
  assert.equal(second.revision, first.revision);
  const current = view();
  assert.equal(current.handoffId, second.id);
  assert.equal(current.diagnosis.round.id, secondRound.id);
  assert.deepEqual(current.diagnosis.evidence, []);
  assert.equal(current.diagnosis.history[0].round.id, firstRound.id);
  assert.equal(current.diagnosis.history[0].evidence[0].id, receipt.id);
  assert.equal(current.diagnosis.history[0].evidence[0].relevance, 'historical');
  assert.equal(current.stage, 'blocked');
  assert.equal(current.label, '旧交接的受管运行待处理');
  assert.deepEqual(current.checks[0], { criterion: technical, source: managedCheckSource, environment: managedCheckEnvironment,
    runId: run.id, handoffId: first.id, status: 'stale', reason: '这条受管检查来自旧交接，当前交接尚无对应结果。',
    nextAction: 'correct' });

  assert.equal(evaluateEvidence(state, null, task).checks[0].receiptId, receipt.id);
  assert.equal(act('codex.start', { taskId: task.id, expectedRevision: task.revision, handoffId: second.id }).id, run.id);
  assert.equal(state.codexRuns.length, 1);
  assert.throws(() => act('codex.resume', { id: run.id }), /确认旧执行已停止/);
});

test('an Owner and a manual delivery cannot write or impersonate the managed check', () => {
  const state = emptyState();
  const owner = (action, data) => applyAction(state, action, data, { name: 'owner' }, { codexEnabled: true });
  const project = owner('project.create', { name: '合成证据' });
  const task = owner('task.create', { projectId: project.id, title: '合成任务', criteria: [technical, manual] });
  owner('task.confirm', { id: task.id, expectedRevision: 1, criterionRules: [rule] });
  const handoff = owner('handoff.create', { taskId: task.id });
  const report = owner('delivery.submit', { projectId: project.id, taskId: task.id, handoffId: handoff.id,
    revision: handoff.revision, inputDigest: handoff.inputDigest, reportId: 'manual-fake-pass',
    summary: '声称本机测试通过', artifact: { kind: 'git_commit', commit } });
  const candidate = owner('candidate.create', { deliveryId: report.id });
  const forged = { candidateId: candidate.id, criterion: technical, result: 'pass', notes: '自报通过',
    source: managedCheckSource, environment: managedCheckEnvironment };
  assert.throws(() => owner('evidence.add', forged), { statusCode: 409 });
  assert.throws(() => owner('codex.step', { id: 'run', checkResult: forged }), { statusCode: 404 });
  const observation = owner('evidence.add', { ...forged, criterion: manual });
  assert.equal(observation.source, 'owner_observation');
  assert.deepEqual(candidate.gate.checks.map(({ status }) => status), ['not_run', 'passed']);
  assert.throws(() => owner('candidate.decide', { id: candidate.id, decision: 'accept',
    expectedGateDigest: candidate.gate.digest, reason: '尝试验收' }), { statusCode: 409 });
});

test('the Windows executor rechecks the exact commit, clean worktree and pinned test bytes after independent testing',
  { skip: process.platform !== 'win32' }, async (t) => {
    const folder = await mkdtemp(resolve(tmpdir(), 'devhub-fixed-check-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const repository = resolve(folder, 'repo');
    for (const name of ['.git', 'src', 'tests']) await mkdir(resolve(repository, name), { recursive: true });
    for (const path of [source, fixed]) await writeFile(resolve(repository, path), '// simulated Git files\n');
    const gitExecutable = resolve(folder, 'git', 'cmd', 'git.exe');
    const codexExecutable = resolve(folder, 'codex.exe');
    const handoff = { id: 'h', revision: 1, title: 'synthetic', baselineRef: baseline, criterionRules: [rule] };
    const saved = { id: 'd', source: 'agent', summary: '本机受管 Codex 已交付，测试结果与范围以同一提交的独立检查为准。',
      artifact: { kind: 'git_commit', commit } };
    const receipt = 'report-1';
    for (const mode of ['clean', 'dirty', 'other-head', 'test-bytes']) {
      let head = baseline;
      let dirty = false;
      let testBlob = blob;
      const runProcess = async ({ args }) => {
        const cmd = args[args.indexOf('--') + 1];
        const parameters = args.slice(args.indexOf('core.fsmonitor=false') + 1);
        let stdout = '';
        if (cmd === 'cmd.exe') stdout = 'DEVHUB_MXC_OK';
        else if (cmd === process.execPath) {
          stdout = tap({});
          if (mode === 'dirty') dirty = true;
          if (mode === 'other-head') head = other;
          if (mode === 'test-bytes') testBlob = other;
        } else {
          assert.equal(cmd, gitExecutable);
          const [op, arg] = parameters;
          if (op === 'rev-parse') stdout = {
            '--show-toplevel': repository, '--git-common-dir': '.git', '--verify': blob, HEAD: head,
          }[arg];
          if (op === 'status' && dirty) stdout = ` M ${source}\0`;
          if (op === 'hash-object') stdout = testBlob;
          if (op === 'rev-list') stdout = `${head} ${baseline}`;
          if (op === 'show') stdout = `DevHub managed result ${receipt}`;
          if (op === 'diff') stdout = `M\0${source}\0`;
        }
        return { code: 0, stdout, naturalExit: true };
      };
      const executor = createCodexExecutor({ workspaceRoot: folder, repository, gitExecutable, codexExecutable, runProcess,
        recipes: { synthetic: { files: [source], tests: [fixed] } } });
      const plan = await executor.inspect(handoff);
      head = commit;
      const observed = [];
      const execute = executor.execute({ run: { plan, handoffId: 'h', revision: 1, attempt: 2, reportId: receipt },
        handoff, grant: null, findDelivery: async () => saved, onStep: async (event) => observed.push(event) });
      if (mode === 'clean') {
        assert.equal((await execute).commit, commit);
        assert.equal(observed.find(({ checkResult }) => checkResult)?.checkResult.status, 'passed');
      } else {
        await assert.rejects(execute, /必须干净|候选提交发生变化|固定检查文件与交接基线不一致/);
        assert(observed.every(({ checkResult }) => !checkResult));
      }
    }
  });
