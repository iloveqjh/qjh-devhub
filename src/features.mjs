import { randomUUID } from 'node:crypto';
import { digest } from './store.mjs';
import { assertActiveProject, assertActiveTask } from './project-management.mjs';

const kinds = ['component', 'module', 'feature'];
const codeKinds = ['page', 'api', 'core', 'data', 'test', 'docs'];
const keyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const maxDepth = 8;
const handoffLinkLimit = 24;

function reject(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function text(value, label, limit, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || value.includes('\0')) {
    reject(400, `${label}请填写有效内容。`);
  }
  return value.trim().normalize('NFC');
}

function row(rows, id) {
  const result = typeof id === 'string' && rows.find((item) => item.id === id);
  if (!result) reject(404, '该项目记录不存在或不可访问。');
  return result;
}

function kindValue(value, choices) {
  if (!choices.includes(value)) reject(400, '类型无效。');
  return value;
}

function identityKey(value, label) {
  if (typeof value !== 'string' || !keyPattern.test(value)) reject(400, `${label}格式无效。`);
  return value;
}

function pathParts(value) {
  const path = text(value, '代码路径', 300).replaceAll('\\', '/');
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[:<>"|?*\x00-\x1f]|[. ]$/.test(part))) {
    reject(400, '仅可记录仓库内的相对文件路径，不能含上跳目录、盘符或特殊字符。');
  }
  return path;
}

function line(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!Number.isInteger(value) || value < 1 || value > 10_000_000) reject(400, '行号必须是正整数。');
  return value;
}

function normalizeCode(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) reject(400, '代码位置无效。');
  const lineStart = line(data.lineStart);
  const lineEnd = line(data.lineEnd);
  if (lineEnd !== null && (lineStart === null || lineEnd < lineStart)) reject(400, '结束行号不能小于起始行号。');
  const repository = text(data.repository, '仓库别名', 80, true);
  if (repository) identityKey(repository, '仓库别名');
  const gitRef = text(data.gitRef, 'Git 提交', 64, true).toLowerCase();
  if (gitRef && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(gitRef)) reject(400, '请填写完整的 Git commit SHA。');
  return {
    kind: kindValue(data.kind, codeKinds), path: pathParts(data.path), repository, gitRef,
    symbol: text(data.symbol, '代码符号', 240, true), note: text(data.note, '关联说明', 400, true), lineStart, lineEnd,
  };
}

const codeKey = (item) => JSON.stringify([item.kind, item.repository, item.path, item.symbol, item.gitRef, item.lineStart, item.lineEnd]);
const nodeNameKey = (item) => JSON.stringify([item.parentId, item.kind, item.name.normalize('NFKC').toLowerCase()]);

function ancestors(feature, byId) {
  const result = [];
  const seen = new Set();
  let entry = feature;
  while (entry) {
    if (seen.has(entry.id)) reject(409, '功能地图不能形成循环。');
    seen.add(entry.id);
    result.push(entry);
    if (result.length > maxDepth) reject(409, `功能地图最多 ${maxDepth} 层。`);
    if (entry.parentId === null) break;
    entry = byId.get(entry.parentId);
    if (!entry) reject(404, '找不到同项目的父节点。');
  }
  return result.reverse();
}

function checkTree(nodes) {
  const byId = new Map(nodes.map((item) => [item.id, item]));
  const names = new Set();
  for (const node of nodes) {
    const key = nodeNameKey(node);
    if (names.has(key)) reject(409, '同一分支已存在同类型、同名称的节点。');
    names.add(key);
    const chain = ancestors(node, byId);
    if (chain.length > 1 && (node.kind === 'component' || (node.kind === 'module' && chain.at(-2).kind === 'feature'))) {
      reject(409, '组件在根层，模块可放在组件或模块下，功能可继续拆分。');
    }
  }
}

const byProject = (rows, projectId) => rows.filter((item) => item.projectId === projectId);
const newRecord = (fields) => ({ id: randomUUID(), ...fields, createdAt: new Date().toISOString() });

function shapeFeature(data, projectId, parentId = null) {
  return {
    projectId, parentId, kind: kindValue(data.kind, kinds), name: text(data.name, '名称', 120),
    description: text(data.description, '说明', 2400, true),
  };
}

function verifyParent(state, projectId, parentId) {
  if (parentId === undefined || parentId === null || parentId === '') return null;
  if (row(state.features, parentId).projectId !== projectId) reject(404, '找不到同项目的父节点。');
  return parentId;
}

function newLink(code, feature) {
  return newRecord({ ...code, featureId: feature.id, projectId: feature.projectId, revision: 1 });
}

function normalizeManifest(manifest) {
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.features) ||
      manifest.features.length === 0 || manifest.features.length > 100) reject(400, '导入需要版本 1，清单包含 1–100 个节点。');
  let count = 0;
  const seen = new Set();
  return manifest.features.map((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) reject(400, '功能节点无效。');
    const key = identityKey(input.key, '节点 key');
    if (seen.has(key)) reject(400, '清单中存在重复 key。');
    seen.add(key);
    const parentKey = input.parentKey === null || input.parentKey === undefined || input.parentKey === '' ? null : identityKey(input.parentKey, '父节点 key');
    const code = input.code ?? [];
    if (!Array.isArray(code) || code.length > 60 || (count += code.length) > 500) reject(400, '每个节点最多 60 个代码位置，整份清单最多 500 个。');
    const normalizedCode = code.map(normalizeCode);
    if (new Set(normalizedCode.map(codeKey)).size !== code.length) reject(400, '清单中有重复的代码位置。');
    const { kind, name, description } = shapeFeature(input, null);
    return { key, parentKey, kind, name, description, code: normalizedCode };
  });
}

function mapImport(state, data, commit) {
  const project = row(state.projects, data.projectId);
  assertActiveProject(project);
  const features = byProject(state.features, project.id);
  const links = byProject(state.codeLinks, project.id);
  const input = normalizeManifest(data.manifest);
  const previewDigest = digest({ projectId: project.id, input, features: features.slice().sort((a, b) => a.id.localeCompare(b.id)),
    links: links.slice().sort((a, b) => a.id.localeCompare(b.id)) });
  const byKey = new Map(features.filter((item) => item.manifestKey).map((item) => [item.manifestKey, item]));
  const planned = new Map();
  for (const entry of input) {
    const current = byKey.get(entry.key);
    planned.set(entry.key, { entry, current, feature: current ?? { id: `new:${entry.key}`, ...shapeFeature(entry, project.id), manifestKey: entry.key, revision: 1 } });
  }
  for (const { entry, current, feature } of planned.values()) {
    const parent = entry.parentKey ? (planned.get(entry.parentKey)?.feature ?? byKey.get(entry.parentKey)) : null;
    if (entry.parentKey && !parent) reject(400, `清单节点 ${entry.key} 引用的父节点不存在。`);
    const fields = shapeFeature(entry, project.id, parent?.id ?? null);
    if (current && ['kind', 'name', 'description', 'parentId'].some((key) => current[key] !== fields[key])) {
      reject(409, `节点 ${entry.key} 已存在且内容有变化。可在工作台编辑后重新预览。`);
    }
    if (!current) Object.assign(feature, fields);
  }
  checkTree([...features, ...[...planned.values()].filter(({ current }) => !current).map(({ feature }) => feature)]);
  const linksByFeature = new Map();
  for (const link of links) {
    if (!linksByFeature.has(link.featureId)) linksByFeature.set(link.featureId, new Map());
    linksByFeature.get(link.featureId).set(codeKey(link), link);
  }
  const additions = [];
  for (const item of planned.values()) {
    const existing = linksByFeature.get(item.feature.id);
    const missing = item.entry.code.filter((code) => {
      const link = existing?.get(codeKey(code));
      if (link && link.note !== code.note) reject(409, `节点 ${item.entry.key} 的代码位置已存在，但说明不同。`);
      return !link;
    });
    additions.push({ ...item, missing });
  }
  const summary = { projectId: project.id, previewDigest, addedFeatures: additions.filter((item) => !item.current).length,
    addedCodeLinks: additions.reduce((count, item) => count + item.missing.length, 0), existingFeatures: additions.filter((item) => item.current).length,
    entries: additions.map(({ entry, current, missing }) => ({ key: entry.key, name: entry.name, kind: entry.kind,
      codeLinks: entry.code.length, status: !current ? 'new' : missing.length ? 'add_links' : 'existing' })) };
  if (!commit) return summary;
  if (!summary.addedFeatures && !summary.addedCodeLinks) return { ...summary, duplicate: true };
  if (previewDigest !== data.previewDigest) reject(409, '项目功能地图已变化。请重新预览后导入。');
  const newIds = new Map(additions.filter((item) => !item.current).map(({ feature }) => [feature.id, randomUUID()]));
  for (const item of additions) {
    const record = item.current ?? { ...item.feature, id: newIds.get(item.feature.id),
      parentId: newIds.get(item.feature.parentId) ?? item.feature.parentId, createdAt: new Date().toISOString() };
    if (!item.current) state.features.push(record);
    for (const code of item.missing) state.codeLinks.push(newLink(code, record));
  }
  return summary;
}

export function previewFeatureImport(state, data) {
  return mapImport(state, data, false);
}

export function handleFeature(state, action, data) {
  if (action.startsWith('feature.')) {
    const projectId = ['feature.create', 'feature.import'].includes(action) ? data.projectId :
      row(state.features, action === 'feature.update' ? data.id : data.featureId).projectId;
    assertActiveProject(row(state.projects, projectId));
  }
  switch (action) {
    case 'feature.create': {
      const project = row(state.projects, data.projectId);
      const feature = newRecord({ ...shapeFeature(data, project.id, verifyParent(state, project.id, data.parentId)), revision: 1 });
      checkTree([...byProject(state.features, project.id), feature]);
      state.features.push(feature);
      return feature;
    }
    case 'feature.update': {
      const feature = row(state.features, data.id);
      if (data.expectedRevision !== feature.revision) reject(409, '功能节点已更新，请刷新再保存。');
      const parentId = data.parentId === undefined ? feature.parentId : verifyParent(state, feature.projectId, data.parentId);
      const updated = { ...feature, ...shapeFeature({ ...feature, ...data, kind: feature.kind }, feature.projectId, parentId),
        revision: feature.revision + 1, updatedAt: new Date().toISOString() };
      checkTree(byProject(state.features, feature.projectId).map((item) => item.id === feature.id ? updated : item));
      Object.assign(feature, updated);
      return feature;
    }
    case 'feature.linkCode': {
      const feature = row(state.features, data.featureId);
      const code = normalizeCode(data);
      if (state.codeLinks.some((link) => link.featureId === feature.id && codeKey(link) === codeKey(code))) reject(409, '此功能已关联这个代码位置。');
      const link = newLink(code, feature);
      state.codeLinks.push(link);
      return link;
    }
    case 'feature.updateCode': {
      const feature = row(state.features, data.featureId);
      const link = row(state.codeLinks, data.id);
      if (link.featureId !== feature.id || link.projectId !== feature.projectId) reject(404, '该代码关联不存在或不可访问。');
      if ((link.revision ?? 1) !== data.expectedRevision) reject(409, '代码位置已更新，请刷新再保存。');
      const code = normalizeCode({ ...link, ...data });
      if (state.codeLinks.some((item) => item.id !== link.id && item.featureId === feature.id && codeKey(item) === codeKey(code))) {
        reject(409, '此功能已关联这个代码位置。');
      }
      Object.assign(link, code, { revision: data.expectedRevision + 1, updatedAt: new Date().toISOString() });
      return link;
    }
    case 'feature.unlinkCode': {
      const feature = row(state.features, data.featureId);
      const link = row(state.codeLinks, data.id);
      if (link.featureId !== feature.id || link.projectId !== feature.projectId) reject(404, '该代码关联不存在或不可访问。');
      state.codeLinks = state.codeLinks.filter((item) => item.id !== link.id);
      return link;
    }
    case 'task.setFeature': {
      const task = row(state.tasks, data.id);
      assertActiveTask(state, task);
      const feature = data.featureId === null ? null : row(state.features, data.featureId);
      if (feature && feature.projectId !== task.projectId) reject(404, '该项目中不存在此功能。');
      task.featureId = feature?.id ?? null;
      return task;
    }
    case 'feature.import': return mapImport(state, data, true);
    default: return undefined;
  }
}

function handoffLinks(links, baselineRef) {
  const versionKey = link => JSON.stringify([link.repository || '', link.gitRef || '']);
  const symbolKey = link => JSON.stringify([link.repository || '', link.kind, link.path, link.symbol || '']);
  const seenSymbols = new Set();
  const ambiguous = new Set();
  for (const link of links) {
    if (!link.symbol) continue;
    const symbol = symbolKey(link);
    const inRevision = JSON.stringify([symbol, link.gitRef || '']);
    if (seenSymbols.has(inRevision)) ambiguous.add(symbol);
    seenSymbols.add(inRevision);
  }
  // A single named symbol may move. Preserve independent ranges for unnamed or overloaded symbols.
  const locationKey = link => {
    const symbol = symbolKey(link);
    return link.symbol && !ambiguous.has(symbol) ? symbol : JSON.stringify([symbol, link.lineStart, link.lineEnd]);
  };
  const lastEdit = link => link.updatedAt ?? link.createdAt ?? '';
  const recentFirst = [...links].reverse().sort((a, b) => lastEdit(b).localeCompare(lastEdit(a)));
  const versionRank = new Map();
  const chosen = new Map();
  for (const link of recentFirst) {
    const version = versionKey(link);
    if (!versionRank.has(version)) versionRank.set(version, versionRank.size);
    const location = locationKey(link);
    const current = chosen.get(location);
    if (!current || (baselineRef && link.gitRef === baselineRef && current.gitRef !== baselineRef)) {
      chosen.set(location, link);
    }
  }
  const matchesBase = link => Boolean(baselineRef && link.gitRef === baselineRef);
  const ranked = links.filter(link => link.gitRef === chosen.get(locationKey(link)).gitRef)
    .sort((a, b) => Number(matchesBase(b)) - Number(matchesBase(a)) || versionRank.get(versionKey(a)) - versionRank.get(versionKey(b)));
  if (ranked.length <= handoffLinkLimit) return ranked;
  // Keep each participating repository visible before filling the remaining slots.
  const picks = new Set();
  const repositories = new Set();
  for (const link of ranked) {
    if (!repositories.has(link.repository)) {
      repositories.add(link.repository);
      picks.add(link);
      if (picks.size === handoffLinkLimit) break;
    }
  }
  for (const link of ranked) {
    if (picks.size === handoffLinkLimit) break;
    picks.add(link);
  }
  return ranked.filter(link => picks.has(link));
}

export function featureContext(state, task, baselineRef = task.baselineRef) {
  if (!task.featureId) return null;
  const map = byProject(state.features, task.projectId);
  const byId = new Map(map.map((item) => [item.id, item]));
  const feature = byId.get(task.featureId);
  if (!feature) reject(409, '任务关联的功能节点已失效，请重新选择。');
  const path = ancestors(feature, byId).map(({ id, kind, name }) => ({ id, kind, name }));
  const links = state.codeLinks.filter((item) => item.featureId === feature.id && item.projectId === task.projectId);
  const codeRefs = handoffLinks(links, baselineRef).map(({ kind, repository, path: file, symbol, note, lineStart, lineEnd, gitRef }) =>
    ({ kind, repository, path: file, symbol, note, lineStart, lineEnd, gitRef }));
  return { id: feature.id, path, codeRefs, totalCodeRefs: links.length };
}
