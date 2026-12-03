const normalized = value => value.normalize('NFC').toLowerCase();
const labeledLine = /^(项目|功能|任务|标题|范围|验收)(?:标准)?\s*[:：]\s*(.*)$/;

function namedRecords(source, records) {
  const byName = new Map();
  for (const record of records.filter(item => item.name)) {
    const name = normalized(record.name);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(record);
  }
  const matches = [];
  for (const name of [...byName.keys()].sort((left, right) => right.length - left.length)) {
    if (!source.includes(name)) continue;
    matches.push(...byName.get(name));
    source = source.replaceAll(name, ' ');
  }
  return matches;
}

export function deliveryDraftSuggestion(request, projects, features) {
  const source = normalized(request);
  const projectsNamed = namedRecords(source, projects);
  if (projectsNamed.length !== 1 || ['paused', 'archived'].includes(projectsNamed[0].activity)) return {};
  const projectId = projectsNamed[0].id;
  const parents = new Set(features.map(feature => feature.parentId));
  const matches = namedRecords(source, features.filter(feature => feature.projectId === projectId &&
    feature.kind === 'feature' && !parents.has(feature.id)));
  if (matches.length > 1) return { projectId };
  const featureId = matches[0]?.id;
  const result = { projectId, ...(featureId && { featureId }) };
  if (projectsNamed[0].structureMode === 'modular' && !featureId) return result;

  const parts = request.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const labeled = parts.map(line => line.match(labeledLine)).filter(Boolean);
  const titles = labeled.filter(([, label]) => label === '任务' || label === '标题').map(([, , value]) => value.trim());
  const scopes = labeled.filter(([, label]) => label === '范围').map(([, , value]) => value.trim());
  const criteria = labeled.filter(([, label]) => label === '验收').map(([, , value]) => value.trim());
  const title = titles.length === 1 ? titles[0] : titles.length ? '' : parts.find(line => !labeledLine.test(line)) ?? '';
  if (title && title.length <= 140 && normalized(title) !== normalized(projectsNamed[0].name)) result.title = title;
  if (scopes.length === 1 && scopes[0] && scopes[0].length <= 1200) result.scope = scopes[0];
  if (criteria.length && criteria.length <= 12 && criteria.every(value => value && value.length <= 160) &&
      new Set(criteria).size === criteria.length) result.criteria = criteria;
  return result;
}
