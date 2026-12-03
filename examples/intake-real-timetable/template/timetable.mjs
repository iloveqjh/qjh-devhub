// Each course has a cohort, identifier, title and time. Changes identify either
// a complete replacement course or an explicit cancellation by cohort and ID.
export function applyTimetableChanges(current, changes) {
  const additions = changes
    .filter((change) => change.action === 'upsert')
    .map((change) => ({ ...change.course }));
  return [...current, ...additions];
}
