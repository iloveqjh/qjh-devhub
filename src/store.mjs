import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import postgres from 'postgres';
import { interruptCodexRuns, validateStoredCodexChecks } from './codex-jobs.mjs';
import { validatePlanning } from './planning.mjs';
import { validateProjectManagement } from './project-management.mjs';
import { validateWorkBoundaries } from './work-boundaries.mjs';
import { intakeCollections, validateIntakeBackup } from './intake.mjs';
import { openLocalLease } from './local-lease.mjs';
import { validateDiagnosisBackup } from './diagnosis.mjs';

const originalCollections = [
  'ideas', 'experiments', 'opportunities', 'engagements', 'projects', 'tasks',
  'handoffs', 'deliveries', 'candidates', 'evidence', 'releases', 'runs', 'grants', 'audit',
];
const evidenceCollections = [...originalCollections, 'memory', 'attachments'];
const featureCollections = [...evidenceCollections, 'features', 'codeLinks'];
const directionCollections = [...featureCollections, 'directionReports', 'corrections'];
const baselineCollections = [...directionCollections, 'codexRuns'];
const pilotCollections = [...baselineCollections, ...intakeCollections];
export const collections = [...pilotCollections, 'diagnosisRounds'];

export const emptyState = () => Object.fromEntries(collections.map((name) => [name, []]));

function upgradeState(stored) {
  // Earlier native builds could encode the serialized state as a JSONB string.
  const state = typeof stored === 'string' ? JSON.parse(stored) : stored;
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      Object.keys(state).some((key) => !collections.includes(key) || !Array.isArray(state[key]))) {
    throw new Error('工作区存储格式无法识别。请保留原数据并从确认过的备份恢复。');
  }
  return { ...emptyState(), ...state };
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const members = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');

async function connect({ directory, databaseUrl, recoverStaleLock = false }) {
  if (databaseUrl) {
    const url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
      !/^\/devhub_[a-z0-9_]+$/.test(url.pathname) || url.search || url.hash) {
      throw new Error('数据库必须是本机专用的 devhub_* PostgreSQL 数据库。');
    }
    const client = postgres(url.toString(), { max: 3, onnotice() {} });
    const query = (connection) => (statement, parameters = []) => connection.unsafe(statement, parameters);
    let lease;
    return {
      rows: query(client), transaction: (run) => client.begin((tx) => run(query(tx))),
      async acquire() {
        const reserved = await client.reserve();
        try {
          const [result] = await reserved.unsafe('SELECT pg_try_advisory_lock(1844729231) AS locked');
          if (!result.locked) throw new Error('这个 QJH DevHub 数据库已由另一个实例使用。');
          lease = reserved;
        } catch (error) {
          reserved.release();
          throw error;
        }
      },
      async close() {
        try {
          if (lease) {
            try { await lease.unsafe('SELECT pg_advisory_unlock(1844729231)'); }
            finally { lease.release(); }
          }
        } finally { await client.end(); }
      },
      mode: 'postgres',
    };
  }

  let unlock;
  if (directory !== 'memory://') {
    const dataPath = resolve(directory);
    await mkdir(dataPath, { recursive: true });
    directory = await realpath(dataPath);
    unlock = await openLocalLease(`${directory}.lock`, recoverStaleLock);
  }
  let client;
  try {
    client = await PGlite.create(directory);
  } catch (error) {
    await unlock?.();
    throw error;
  }
  const query = (connection) => async (statement, parameters = []) => (await connection.query(statement, parameters)).rows;
  return {
    rows: query(client), transaction: (run) => client.transaction((tx) => run(query(tx))),
    async close() {
      try { await client.close(); }
      finally { await unlock?.(); }
    },
    mode: 'pglite',
  };
}

export async function createStore(config) {
  const connection = await connect(config);
  try {
    await connection.acquire?.();
    await connection.rows(`CREATE TABLE IF NOT EXISTS devhub_workspace_v1 (
      id integer PRIMARY KEY CHECK (id = 1), state jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await connection.rows('INSERT INTO devhub_workspace_v1 (id, state) VALUES (1, $1::text::jsonb) ON CONFLICT DO NOTHING', [JSON.stringify(emptyState())]);
  } catch (error) {
    await connection.close();
    throw error;
  }
  return {
    mode: connection.mode,
    close: connection.close,
    async read() {
      const [row] = await connection.rows('SELECT state FROM devhub_workspace_v1 WHERE id = 1');
      return upgradeState(row.state);
    },
    async readIfChanged(previous = '') {
      const [row] = await connection.rows(
        'SELECT xmin::text AS version, CASE WHEN xmin::text <> $1 THEN state END AS state FROM devhub_workspace_v1 WHERE id = 1',
        [previous],
      );
      return { version: row.version, state: row.state === null ? null : upgradeState(row.state) };
    },
    mutate(operation) {
      return connection.transaction(async (query) => {
        const [row] = await query('SELECT state FROM devhub_workspace_v1 WHERE id = 1 FOR UPDATE');
        const state = upgradeState(row.state);
        const result = await operation(state);
        await query('UPDATE devhub_workspace_v1 SET state = $1::text::jsonb, updated_at = now() WHERE id = 1 AND state IS DISTINCT FROM $1::text::jsonb', [JSON.stringify(state)]);
        return { result, state };
      });
    },
  };
}

export function exportBackup(state, files = []) {
  const clean = structuredClone(state);
  clean.grants = [];
  clean.runs = clean.runs.map(({ attemptToken, ...run }) => run);
  clean.codexRuns = clean.codexRuns.map(({ grantId, pid, jobName, processStartedAt, plan, ...run }) => run);
  if (files.length !== clean.attachments.length) throw new Error('无法导出不完整的附件备份。');
  const hasIntake = intakeCollections.some((key) => clean[key]?.length);
  const hasDiagnosis = clean.diagnosisRounds?.length > 0;
  if (!hasDiagnosis) {
    delete clean.diagnosisRounds;
    if (!hasIntake) for (const key of intakeCollections) delete clean[key];
  }
  const schemaVersion = hasDiagnosis ? 9 : hasIntake ? 8 : 7;
  return { schemaVersion, exportedAt: new Date().toISOString(), sha256: digest({ state: clean, files }), state: clean, files };
}

export function restoreBackup(state, backup) {
  if (Object.values(state).some((records) => records.length)) throw new Error('恢复目标必须为空。');
  const legacy = backup?.schemaVersion === 1;
  const keys = { 1: originalCollections, 2: evidenceCollections, 3: featureCollections, 4: directionCollections,
    5: baselineCollections, 6: baselineCollections, 7: baselineCollections, 8: pilotCollections, 9: collections }[backup?.schemaVersion];
  if (!backup?.state || !Number.isInteger(backup.schemaVersion) || !keys || (!legacy && !Array.isArray(backup.files)) ||
      digest(legacy ? backup.state : { state: backup.state, files: backup.files }) !== backup.sha256 ||
      Object.keys(backup.state).some((key) => !keys.includes(key) && !((intakeCollections.includes(key) || key === 'diagnosisRounds') &&
        Array.isArray(backup.state[key]) && backup.state[key].length === 0)) ||
      !keys.every((key) => Array.isArray(backup.state[key])) || backup.state.grants.length) {
    throw new Error('备份格式、版本或摘要校验失败。');
  }
  const stored = upgradeState(backup.state);
  for (const key of collections) {
    const records = stored[key];
    const ids = new Set(records.map((item) => item?.id));
    if (ids.size !== records.length || [...ids].some((id) => typeof id !== 'string' || !id)) {
      throw new Error(`备份存在重复或无效标识：${key}`);
    }
  }
  const requiredLinks = {
    experiments: { ideaId: 'ideas' }, engagements: { opportunityId: 'opportunities', projectId: 'projects' },
    tasks: { projectId: 'projects' }, handoffs: { taskId: 'tasks', projectId: 'projects' },
    deliveries: { handoffId: 'handoffs', taskId: 'tasks', projectId: 'projects' },
    candidates: { deliveryId: 'deliveries', taskId: 'tasks', projectId: 'projects' },
    evidence: { candidateId: 'candidates' }, releases: { projectId: 'projects' },
    runs: { taskId: 'tasks', projectId: 'projects', handoffId: 'handoffs' },
    memory: { projectId: 'projects' }, attachments: { projectId: 'projects', evidenceId: 'evidence', candidateId: 'candidates' },
    features: { projectId: 'projects' }, codeLinks: { projectId: 'projects', featureId: 'features' },
    directionReports: { projectId: 'projects', taskId: 'tasks', handoffId: 'handoffs' }, corrections: { projectId: 'projects', taskId: 'tasks' },
    codexRuns: { projectId: 'projects', taskId: 'tasks', handoffId: 'handoffs' },
  };
  for (const [key, relations] of Object.entries(requiredLinks)) {
    for (const record of stored[key]) {
      for (const [field, table] of Object.entries(relations)) {
        const target = stored[table].find((item) => item.id === record[field]);
        if (!target || (record.projectId && target.projectId && record.projectId !== target.projectId)) {
          throw new Error(`备份引用无效：${key}.${field}`);
        }
      }
    }
  }
  const candidateById = new Map(stored.candidates.map(item => [item.id, item]));
  for (const release of stored.releases) {
    if (release.source === 'owner_historical_record') {
      const observed = new Date(release.observedAt);
      if (backup.schemaVersion < 7 || release.candidateId !== null || release.candidateDigest !== null ||
          !['published', 'reverted', 'observed'].includes(release.outcome) ||
          !Number.isFinite(observed.getTime()) || observed.toISOString() !== release.observedAt ||
          [release.sourceRef, release.environment, release.notes].some(value => typeof value !== 'string' || !value.trim())) {
        throw new Error('备份中的历史发布观察缺少事实依据或含有不一致的候选信息。');
      }
    } else {
      const candidate = candidateById.get(release.candidateId);
      if (!candidate || candidate.projectId !== release.projectId ||
          (release.candidateDigest != null && release.candidateDigest !== candidate.digest)) {
        throw new Error('备份引用无效：releases.candidateId');
      }
    }
    if (release.runningVersion !== undefined && (typeof release.runningVersion !== 'string' || release.runningVersion.length > 200)) {
      throw new Error('备份中的发布运行版本无效。');
    }
  }
  const featureIds = new Map(stored.features.map((item) => [item.id, item]));
  for (const node of stored.features) {
    let parentId = node.parentId;
    const seen = new Set([node.id]);
    while (parentId !== null) {
      const parent = featureIds.get(parentId);
      if (!parent || parent.projectId !== node.projectId || seen.has(parent.id) || seen.size >= 8) throw new Error('备份功能地图包含无效层级。');
      seen.add(parent.id);
      parentId = parent.parentId;
    }
  }
  for (const task of stored.tasks) {
    if (task.featureId && featureIds.get(task.featureId)?.projectId !== task.projectId) throw new Error('备份任务功能关联的项目不匹配。');
  }
  for (const idea of stored.ideas.filter(item => item.deliveryRequest && item.routedTaskId)) {
    const task = stored.tasks.find(item => item.id === idea.routedTaskId);
    if (task?.projectId !== idea.projectId || task?.ideaId !== idea.id) throw new Error('备份中的需求归类与关联任务不匹配。');
  }
  const handoffById = new Map(stored.handoffs.map((item) => [item.id, item]));
  for (const report of stored.directionReports) {
    const handoff = handoffById.get(report.handoffId);
    if (handoff.taskId !== report.taskId || handoff.revision !== report.revision) throw new Error('备份方向汇报的交接信息不匹配。');
    const validText = (value, limit) => typeof value === 'string' && Boolean(value.trim()) && value.length <= limit;
    const decision = report.decision;
    if (decision !== undefined && (!decision || !validText(decision.question, 500) ||
        !Array.isArray(decision.options) || decision.options.length > 6 || decision.options.some(option => !validText(option, 160)))) {
      throw new Error('备份中的待决定事项无效。');
    }
    if (report.answer !== undefined && (!decision || !validText(report.answer?.text, 1200) ||
        typeof report.answer.at !== 'string' || !Number.isFinite(Date.parse(report.answer.at)))) {
      throw new Error('备份中的负责人答复无效。');
    }
  }
  validateDiagnosisBackup(stored, backup.schemaVersion, digest);
  for (const correction of stored.corrections.filter((item) => item.previousHandoffId !== undefined)) {
    const previous = handoffById.get(correction.previousHandoffId);
    if (previous?.taskId !== correction.taskId || previous.projectId !== correction.projectId || previous.revision !== correction.fromRevision) {
      throw new Error('备份纠偏的交接信息不匹配。');
    }
  }
  validatePlanning(stored);
  validateProjectManagement(stored, backup.schemaVersion);
  validateWorkBoundaries(stored);
  validateIntakeBackup(stored);
  const checkIds = new Set();
  for (const run of stored.codexRuns) {
    const handoff = handoffById.get(run.handoffId);
    const task = stored.tasks.find((item) => item.id === run.taskId);
    if (handoff.taskId !== run.taskId || handoff.revision !== run.revision || task.projectId !== run.projectId ||
        (handoff.handoffEpoch ?? 0) !== (run.handoffEpoch ?? 0)) {
      throw new Error('备份中 Codex 运行的任务或交接不匹配。');
    }
    const delivery = stored.deliveries.find((item) => item.id === run.deliveryId);
    const runCandidate = stored.candidates.find((item) => item.id === run.candidateId);
    if (run.status === 'succeeded') {
      if (delivery?.handoffId !== run.handoffId || runCandidate?.deliveryId !== delivery.id ||
          delivery?.artifact?.commit !== run.verification?.commit || delivery.reportId !== run.reportId) {
        throw new Error('备份中 Codex 运行的验收依据不匹配。');
      }
    }
    if (backup.schemaVersion < 6 && run.checkResults !== undefined) throw new Error('旧版备份不含受管检查回执。');
    if (backup.schemaVersion < 7 && run.verification?.exit?.method !== undefined) throw new Error('旧版备份不含 Codex 进程结束方式。');
    validateStoredCodexChecks(run, delivery, runCandidate, checkIds);
    if (run.continuation !== undefined) {
      const origin = run.continuation;
      const source = stored.codexRuns.find((item) => item.id === origin?.sourceRunId && item.projectId === run.projectId);
      const candidate = stored.candidates.find((item) => item.id === origin?.sourceCandidateId && item.projectId === run.projectId);
      const decision = candidate?.decisions?.find((item) => item.id === origin?.sourceDecisionId);
      if (!origin || source?.status !== 'succeeded' || source.taskId !== origin.sourceTaskId || source.revision !== origin.sourceTaskRevision ||
          candidate?.id !== source.candidateId || candidate.taskId !== source.taskId || candidate.revision !== source.revision ||
          decision?.decision !== 'accept' || decision.gateDigest !== origin.sourceGateDigest ||
          !Number.isSafeInteger(origin.planRevision) || origin.planRevision < 1 ||
          source.followThrough?.runId !== run.id || source.followThrough.taskId !== run.taskId ||
          source.followThrough.revision !== run.revision || source.followThrough.planRevision !== origin.planRevision) {
        throw new Error('备份中 Codex 接续的计划、上游和原验收决定不匹配。');
      }
    }
  }
  const contents = new Map((backup.files ?? []).map((item) => [item?.id, item?.base64]));
  if (contents.size !== (backup.files ?? []).length || contents.size !== stored.attachments.length || stored.attachments.some((file) => {
    const evidence = stored.evidence.find((item) => item.id === file.evidenceId);
    return evidence?.candidateId !== file.candidateId || typeof contents.get(file.id) !== 'string';
  })) throw new Error('备份的证据附件不完整或归属不匹配。');
  const original = structuredClone(stored);
  for (const request of original.intakeRequests) {
    request.restored = true;
    request.state = 'paused';
    request.reason = '从备份恢复。请在隔离工作区重新安排试验。';
  }
  for (const run of original.runs) {
    delete run.attemptToken;
    if (['queued', 'running', 'awaiting_approval'].includes(run.status)) {
      run.status = 'interrupted';
      run.reason = '从备份恢复，需重新预览并批准。';
    }
  }
  for (const run of original.codexRuns) {
    delete run.grantId;
    delete run.pid;
    delete run.jobName;
    delete run.processStartedAt;
    delete run.plan;
    run.uncertain = false;
    const next = run.followThrough;
    if (next?.status === 'awaiting_acceptance' || (next?.status === 'queued' &&
        !original.codexRuns.some((item) => item.id === next.runId && item.status === 'succeeded'))) {
      Object.assign(next, { status: 'blocked', reason: '从备份恢复，接续需要重新授权。' });
    }
    if (run.status !== 'succeeded') {
      run.status = 'stale';
      run.reason = '从备份恢复。重新确认任务修订和独立工作区后可以创建新运行。';
    }
  }
  interruptCodexRuns(original);
  Object.assign(state, original);
  return Object.fromEntries(collections.map((key) => [key, state[key].length]));
}
