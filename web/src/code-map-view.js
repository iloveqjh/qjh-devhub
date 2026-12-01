const normalizedPath = value => String(value ?? '').trim().replaceAll('\\', '/').toLowerCase()

export function parseCodeQuery(input) {
  const text = normalizedPath(input)
  const parts = text.split(/\s*·\s*/)
  const repository = parts.length === 2 ? parts[0] : ''
  const location = parts.length === 2 ? parts[1] : text
  const match = /^(.*?)(?::|#l)(\d+)(?:[-–]l?(\d+))?$/.exec(location)
  if (!match) return { text, repository, file: location }
  return { text, repository, file: match[1], start: Number(match[2]), end: Number(match[3] ?? match[2]) }
}

export function codeMatches(link, query) {
  const repository = normalizedPath(link.repository)
  if (query.repository && query.repository !== repository) return false
  const path = normalizedPath(link.path)
  if (query.start === undefined) {
    return `${repository} ${path} ${normalizedPath(link.symbol)}`.includes(query.file)
  }
  if (path !== query.file && !path.endsWith('/' + query.file)) return false
  return query.start >= 1 && query.end >= query.start && Boolean(link.lineStart) &&
    link.lineStart <= query.end && (link.lineEnd ?? link.lineStart) >= query.start
}

export function branchTaskCounts(nodesById, tasks, workflowByTask) {
  const counts = new Map()
  for (const task of tasks) {
    if (task.activity && task.activity !== 'active') continue
    const view = workflowByTask.get(task.id)
    const accepted = view?.stage === 'accepted' && !view.boundaryIssue
    const visited = new Set()
    for (let node = nodesById.get(task.featureId); node && !visited.has(node.id); node = nodesById.get(node.parentId)) {
      visited.add(node.id)
      const total = counts.get(node.id) ?? { tasks: 0, accepted: 0 }
      total.tasks++
      if (accepted) total.accepted++
      counts.set(node.id, total)
    }
  }
  return counts
}
