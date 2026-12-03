import assert from 'node:assert/strict';
import test from 'node:test';
import { applyTimetableChanges } from './timetable.mjs';

const original = {
  moved: { cohort: 'A', id: 'course-1', name: '算法', time: '周一 09:00' },
  cancelled: { cohort: 'A', id: 'course-2', name: '英语', time: '周二 14:00' },
  untouched: { cohort: 'A', id: 'course-3', name: '物理', time: '周三 10:00' },
  other: { cohort: 'B', id: 'course-1', name: '算法', time: '周一 09:00' },
  personal: { cohort: 'personal', id: 'course-1', name: '算法', time: '周五 16:00' },
};

const revised = { ...original.moved, time: '周四 11:00' };
const baseline = Object.values(original);
const delta = [
  { action: 'upsert', course: revised },
  { action: 'cancel', cohort: original.cancelled.cohort, id: original.cancelled.id },
];

function sameCourse(course, expected) {
  return course.cohort === expected.cohort && course.id === expected.id;
}

function ordered(timetable) {
  return timetable.toSorted((left, right) =>
    left.cohort.localeCompare(right.cohort, 'en') || left.id.localeCompare(right.id, 'en'));
}

const run = (current = baseline, changes = delta) =>
  applyTimetableChanges(structuredClone(current), structuredClone(changes));

test('A 班改期后旧课消失，新课只有一条', () => {
  assert.deepEqual(run().filter((course) => sameCourse(course, original.moved)), [revised]);
});

test('只有明确取消的课程被删除', () => {
  const removed = run();
  assert.equal(removed.some((course) => sameCourse(course, original.cancelled)), false);
  assert.ok(run(baseline, delta.slice(0, 1)).some((course) => sameCourse(course, original.cancelled)));
});

test('本次增量未提及的课程保留', () => {
  assert.deepEqual(run().filter((course) => sameCourse(course, original.untouched)), [original.untouched]);
});

test('同名 B 班和个人条目保持不变', () => {
  assert.deepEqual(ordered(run().filter((course) => course.cohort !== original.moved.cohort)),
    ordered([original.other, original.personal]),
    '同步 A 班时应完整保留同名的其他分组与个人条目');
});

test('相同数据重放不重复', () => {
  const once = run();
  const twice = run(once);
  assert.deepEqual(ordered(twice), ordered(once));
  const identities = twice.map(({ cohort, id }) => JSON.stringify([cohort, id]));
  assert.equal(new Set(identities).size, identities.length);
});
