import { applyAction } from './core.mjs';

export function seedDemo(state) {
  if (state.projects.length || state.ideas.length || state.opportunities.length) return { seeded: false };
  const create = (action, payload) => applyAction(state, action, payload, { name: 'demo_seed' });
  const web = create('project.create', { name: '账单整理器', type: 'Web 工具', description: '合成演示 · 在本机导入样例账单、处理重复行并查看周汇总。' });
  const device = create('project.create', { name: '校内设备演练', type: '设备验证', description: '合成演示 · 用模拟设备验证提示与异常处理。' });
  const task = create('task.create', { projectId: web.id, title: '让首次操作提示可见',
    description: '合成任务。仅修改 settings.json 的 showHints 为 true，保留浅色主题。', criteria: ['显示操作提示', '保留原有浅色主题'] });
  task.fixture = true;
  create('task.confirm', { id: task.id, expectedRevision: 1 });
  const importTask = create('task.create', { projectId: web.id, title: '复查重复导入的提示', description: '用合成样例重复导入，复查新增为 0 行时的提示。', criteria: ['重复导入新增 0 行'] });
  const mapNode = (kind, name, parentId) => create('feature.create', { projectId: web.id, parentId, kind, name });
  const component = mapNode('component', '账单 Web 应用');
  const modules = [mapNode('module', '使用体验', component.id), mapNode('module', '账单导入', component.id)];
  const hints = mapNode('feature', '首次操作提示', modules[0].id);
  const dedup = mapNode('feature', 'CSV 重复检查', modules[1].id);
  create('feature.linkCode', { featureId: hints.id, kind: 'data', path: 'settings.json', symbol: 'showHints', note: '合成配置演练' });
  create('feature.linkCode', { featureId: dedup.id, kind: 'page', path: 'src/pages/import.vue', note: '合成地图示例路径' });
  create('feature.linkCode', { featureId: dedup.id, kind: 'core', path: 'src/bills/deduplicate.ts', symbol: 'deduplicateBills', note: '合成地图示例路径' });
  create('feature.linkCode', { featureId: dedup.id, kind: 'test', path: 'tests/bills/deduplicate.test.ts', note: '合成地图示例路径' });
  create('task.setFeature', { id: task.id, featureId: hints.id });
  create('task.setFeature', { id: importTask.id, featureId: dedup.id });
  create('task.create', { projectId: device.id, title: '定义设备断开时的提示', description: '仅使用模拟设备，不接触实际硬件。', criteria: ['离线时显示可恢复操作'] });
  const idea = create('idea.create', { title: '每周账单回顾', goal: 'self-use', notes: '合成演示 · 想减少手工合并导出账单的时间。' });
  const experiment = create('experiment.create', { ideaId: idea.id, hypothesis: '本地预览与去重能减少重复记账。', method: '重复导入同一份合成 CSV，记录耗时及新增行数。', threshold: '三次测试均少于 5 分钟，重复导入新增 0 行。' });
  create('experiment.observe', { id: experiment.id, decision: 'support', notes: '合成演示结果 · 第一次耗时 4 分钟，重导 0 行，余下两次待观察。' });
  create('idea.update', { id: idea.id, expectedRevision: idea.revision, status: 'researching', nextAction: '再试两次，检查是否稳定' });
  create('idea.create', { title: '活动签到小工具', goal: 'learning', notes: '合成演示 · 想练习离线名单导入和签到。' });
  const opportunity = create('opportunity.create', { name: '部门工单登记', client: '演示客户 A', notes: '合成委托 · 员工希望在线提交工单，主管只查看本部门记录。' });
  create('opportunity.update', { id: opportunity.id, expectedRevision: opportunity.revision, status: 'discovery', nextAction: '核对跨部门权限范围' });
  return { seeded: true };
}
