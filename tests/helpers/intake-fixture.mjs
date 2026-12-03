import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const baseline = [
  { cohort: 'A', id: 'course-1', name: '算法', time: '周一 09:00' },
  { cohort: 'A', id: 'course-2', name: '英语', time: '周二 14:00' },
  { cohort: 'A', id: 'course-3', name: '物理', time: '周三 10:00' },
  { cohort: 'B', id: 'course-1', name: '算法', time: '周一 09:00' },
  { cohort: 'personal', id: 'course-1', name: '算法', time: '周五 16:00' },
];
const changes = [
  { action: 'upsert', course: { cohort: 'A', id: 'course-1', name: '算法', time: '周四 11:00' } },
  { action: 'cancel', cohort: 'A', id: 'course-2' },
];
const ids = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const sha256 = /^[a-f\d]{64}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const key = (row) => row.cohort + '/' + row.id;
const roles = { assign: 'controller', execute: 'executor', review: 'reviewer', review_result: 'controller' };

export const fixtureTimetableCriteria = Object.freeze([
  'A 班改期后旧课消失，新课只有一条',
  '只有明确取消的课程被删除',
  '本次增量未提及的课程保留',
  '同名 B 班和个人条目保持不变',
  '相同数据重放不重复',
]);

export const fixtureIntakeProfile = {
  name: '合成课表验收',
  goal: '修复合成课表中调课后旧课程仍显示的问题',
  scope: ['仅在本机隔离目录处理 A 班合成课表增量。B 班和个人条目保持原样。'],
  criteria: fixtureTimetableCriteria,
  reviewEnvironment: 'synthetic-timetable-review',
  matchRequest(raw, { carriedGoal }) {
    const normalized = raw.trim().replace(/[\s，,。！!]+/g, '');
    return /^(?:请|帮我)?(?:修复)?调课后旧课还在(?:帮我修一下|请修复|不要动B班|别动B班)?$/i.test(normalized) ||
      carriedGoal && /^(?:这次)?(?:别动|不要动)B班$/i.test(normalized);
  },
};

function sorted(rows) {
  return rows.toSorted((a, b) => key(a).localeCompare(key(b), 'en'));
}

function candidateBinding({ projectId, taskId, requirementVersion, revision, attemptId, handoffId, inputDigest }) {
  return { projectId, taskId, requirementVersion, revision, attemptId, handoffId, inputDigest };
}

function timetableAfter(candidate, rows) {
  const keep = candidate.recipe === 'keep-other-cohorts' ? rows : rows.filter((course) => course.cohort !== 'B');
  const result = new Map(keep.map((course) => [key(course), course]));
  for (const change of candidate.changes) {
    if (change.action === 'cancel') result.delete(key(change));
    else result.set(key(change.course), change.course);
  }
  return sorted(Array.from(result.values()));
}

function evidence(criterion, pass, expected, actual) {
  return {
    criterion,
    status: pass ? 'pass' : 'fail',
    evidence: [`验收项：${criterion}`, `预期：${JSON.stringify(expected)}`, `实际：${JSON.stringify(actual)}`].join('\n'),
  };
}

function reviewChecks(candidate, criteria) {
  const once = timetableAfter(candidate, candidate.baseline);
  const replayed = timetableAfter(candidate, once);
  const originalA = candidate.baseline.filter((row) => row.cohort === 'A');
  const currentA = once.filter((row) => row.cohort === 'A');
  const moved = currentA.filter((row) => row.id === 'course-1');
  const removed = originalA.filter((row) => !currentA.some((current) => current.id === row.id)).map((row) => row.id);
  const unchanged = currentA.find((row) => row.id === 'course-3') ?? null;
  const isolated = once.filter((row) => row.cohort !== 'A');
  const keys = replayed.map(key);
  // The assertions come from the review fixture, independently of the selected recipe.
  const expectedMove = [{ cohort: 'A', id: 'course-1', name: '算法', time: '周四 11:00' }];
  const expectedUntouched = { cohort: 'A', id: 'course-3', name: '物理', time: '周三 10:00' };
  const expectedIsolated = [
    { cohort: 'B', id: 'course-1', name: '算法', time: '周一 09:00' },
    { cohort: 'personal', id: 'course-1', name: '算法', time: '周五 16:00' },
  ];
  const repeatedOnce = isDeepStrictEqual(once, replayed);
  const unique = new Set(keys).size;
  const checks = [
    evidence(fixtureTimetableCriteria[0], isDeepStrictEqual(moved, expectedMove), expectedMove, moved),
    evidence(fixtureTimetableCriteria[1], isDeepStrictEqual(removed, ['course-2']), ['course-2'], removed),
    evidence(fixtureTimetableCriteria[2], isDeepStrictEqual(unchanged, expectedUntouched), expectedUntouched, unchanged),
    evidence(fixtureTimetableCriteria[3], isDeepStrictEqual(isolated, expectedIsolated), expectedIsolated, isolated),
    evidence(fixtureTimetableCriteria[4], repeatedOnce && keys.length === unique, { sameRows: true, duplicateKeys: 0 },
      { sameRows: repeatedOnce, duplicateKeys: keys.length - unique }),
  ];
  const known = new Map(checks.map((item) => [item.criterion, item]));
  return criteria.map((criterion) => known.get(criterion) ?? { criterion, status: 'not_run' });
}

async function putImmutable(path, bytes) {
  try {
    await writeFile(path, bytes, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const prior = await readFile(path);
    if (!prior.equals(bytes)) throw new Error('已有模拟收据或候选内容不同。');
  }
}

function encode(value) {
  return Buffer.from(JSON.stringify(value) + '\n');
}

/**
 * Deterministic external transport substitute. Its files are fixture artifacts
 * and simulated transport acknowledgements, never DevHub task/workflow state.
 */
export async function createTimetableIntakeAdapter({ directory }) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('合成执行器需要明确的绝对测试目录。');
  const artifacts = join(directory, 'timetable-artifacts');
  const receipts = join(directory, 'timetable-transport-receipts');
  await Promise.all([mkdir(artifacts, { recursive: true }), mkdir(receipts, { recursive: true })]);
  function envelopeValid(envelope) {
    if (!envelope || typeof envelope !== 'object') return false;
    const { id, phase, role, target, binding, payload } = envelope;
    return ids.test(id) && Object.hasOwn(roles, phase) && role === roles[phase] && typeof target === 'string' && target &&
      binding && payload && typeof payload === 'object';
  }

  async function recorded(envelope) {
    const bytes = await readFile(join(receipts, envelope.id + '.json')).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!bytes) return null;
    const stored = JSON.parse(bytes);
    if (stored.target !== envelope.target || stored.phase !== envelope.phase || stored.requestId !== envelope.requestId ||
        !isDeepStrictEqual(stored.payload, envelope.payload) ||
        !isDeepStrictEqual(stored.receipt.binding, envelope.binding) ||
        stored.receipt.id !== 'fixture-' + envelope.id) throw new Error('模拟收据与派工编号不匹配。');
    return { status: 'sent', externalRef: stored.receipt.id, receipt: stored.receipt };
  }

  async function execute(envelope) {
    const value = {
      version: 1,
      binding: candidateBinding(envelope.binding),
      recipe: envelope.payload.priorFailure ? 'keep-other-cohorts' : 'discard-b-class',
      baseline,
      changes,
    };
    const bytes = encode(value);
    const sha = hash(bytes);
    await putImmutable(join(artifacts, sha + '.json'), bytes);
    return {
      artifact: { kind: 'build_digest', label: '合成课表候选', sha256: sha },
      summary: '已生成当前尝试的合成课表增量候选，等待独立复查。',
      exited: true,
      scopeOk: true,
    };
  }

  async function review(envelope) {
    const { candidate, criteria } = envelope.payload;
    if (!candidate || !Array.isArray(criteria) || candidate.artifact?.kind !== 'build_digest' ||
        !sha256.test(candidate.artifact.sha256)) throw new Error('复查缺少固定候选或验收条件。');
    const bytes = await readFile(join(artifacts, candidate.artifact.sha256 + '.json'));
    if (hash(bytes) !== candidate.artifact.sha256) throw new Error('复查候选的 SHA-256 不一致。');
    const value = JSON.parse(bytes);
    if (value.version !== 1 || !isDeepStrictEqual(value.binding, candidateBinding(envelope.binding)) ||
        !['keep-other-cohorts', 'discard-b-class'].includes(value.recipe)) throw new Error('复查候选属于其他尝试。');
    return {
      candidateDigest: candidate.digest,
      checks: reviewChecks(value, criteria),
      independentlyReviewed: true,
    };
  }

  return {
    async send(envelope) {
      if (!envelopeValid(envelope)) return { status: 'not_sent' };
      try {
        const previous = await recorded(envelope);
        if (previous) return previous;
        const result = envelope.phase === 'execute' ? await execute(envelope) :
          envelope.phase === 'review' ? await review(envelope) : { acknowledged: true };
        const receipt = { id: 'fixture-' + envelope.id, binding: envelope.binding, result };
        await putImmutable(join(receipts, envelope.id + '.json'), encode({
          target: envelope.target, phase: envelope.phase, requestId: envelope.requestId, payload: envelope.payload, receipt,
        }));
        return { status: 'sent', externalRef: receipt.id, receipt };
      } catch {
        return { status: 'unknown' };
      }
    },
    async lookup(envelope) {
      if (!envelopeValid(envelope)) return { status: 'not_sent' };
      try {
        return await recorded(envelope) ?? { status: 'unknown' };
      } catch {
        return { status: 'unknown' };
      }
    },
  };
}
