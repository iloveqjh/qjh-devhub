import { digest } from './store.mjs';

export const reworkMode = 'fixture_rework';
export const fixturePath = 'settings.json';
export const fixtureCriteria = ['显示操作提示', '保留原有浅色主题'];

export function isReworkFixture(task) {
  return task.fixture === true && task.criteria.length === fixtureCriteria.length &&
    fixtureCriteria.every(criterion => task.criteria.includes(criterion)) &&
    (task.criterionRules ?? []).every(rule => rule.source === 'local_check' &&
      rule.environment === 'local-fixture' && !rule.requiresAttachment);
}

export function buildReworkFixture(retry) {
  return {
    summary: retry ? '按上次失败项恢复浅色主题，保留提示。' : '开启操作提示，交给复查步骤核对主题。',
    artifact: { path: fixturePath, content: { showHints: true, theme: retry ? 'light' : 'dark' } },
  };
}

export function checkFixture(artifact) {
  const { content } = artifact;
  return [
    { criterion: fixtureCriteria[0], result: content.showHints ? 'pass' : 'fail',
      reason: '预期显示操作提示，实际' + (content.showHints ? '已显示。' : '未显示。') },
    { criterion: fixtureCriteria[1], result: content.theme === 'light' ? 'pass' : 'fail',
      reason: '预期保留浅色主题，实际是' + (content.theme === 'light' ? '浅色。' : '深色。') },
  ];
}

export function reviewReworkFixture(artifact) {
  return {
    summary: '独立的固定检查从交付产物逐项核对配置。',
    candidateDigest: digest(artifact),
    checks: checkFixture(artifact),
  };
}

export function recoverRunsOnStart(state, reworkEnabled) {
  for (const run of state.runs) {
    if (run.status !== 'running') continue;
    delete run.attemptToken;
    if (run.mode === reworkMode && reworkEnabled) {
      // This mode has no external process or write target. Committed steps are the receipt.
      run.status = 'queued';
      run.recoveredAt = new Date().toISOString();
      continue;
    }
    run.status = 'interrupted';
    if (run.mode === 'ollama') run.capacityUnconfirmed = true;
    run.reason = '服务已重启，请核对正在进行的模型调用。';
  }
}
