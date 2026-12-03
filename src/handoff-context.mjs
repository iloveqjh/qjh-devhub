export function priorConstraints(correction) {
  const retained = Array.isArray(correction?.retainedConstraints) ? correction.retainedConstraints : [];
  const direction = typeof correction?.direction === 'string' ? correction.direction.split(/\r?\n/) : [];
  return [...new Set([
    ...retained.filter(item => typeof item === 'string'),
    ...direction.map(line => line.trim()),
  ])].filter(Boolean).slice(0, 12);
}

export function failedReviewChecks(candidate) {
  return candidate?.gate?.checks?.filter(check => check.status === 'failed') ?? [];
}
