import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createAttachmentStore } from '../../src/attachments.mjs';
import { applyAction } from '../../src/core.mjs';
import { createTimetableIntakeAdapter, fixtureIntakeProfile } from './intake-fixture.mjs';
import { persistedIntakeTargets } from '../../src/intake.mjs';
import { createApp } from '../../src/server.mjs';
import { createStore } from '../../src/store.mjs';

const projectType = '合成试验';
const owner = { name: 'owner' };

export async function startIntakePilot({
  directory, port, ownerCode, runIntakeWorker = true,
  wrapAdapter = (adapter) => adapter,
  intakeRecovery, intakeReadOnly = false,
  onError = () => {},
}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 4180) {
    throw new Error('请选择与日常工作台不同的本机测试端口。');
  }
  await mkdir(directory, { recursive: true });
  const isolated = await realpath(directory);
  const profile = fixtureIntakeProfile;
  const projectName = profile.name;
  for (const child of ['workspace', 'attachments', 'simulation']) {
    const path = join(isolated, child);
    await mkdir(path, { recursive: true });
    if (await realpath(path) !== path) throw new Error('测试数据目录不能指向其他位置。');
  }
  const store = await createStore({ directory: join(isolated, 'workspace'), recoverStaleLock: true });
  let app;
  try {
    const { result: project } = await store.mutate((state) => {
      if (state.projects.length === 0) {
        return applyAction(state, 'project.create', {
          name: projectName, type: projectType, description: profile.goal,
        }, owner);
      }
      if (state.projects.length !== 1 || state.projects[0].name !== projectName || state.projects[0].type !== projectType) {
        throw new Error('此测试实例只能使用它自己的合成项目工作区。');
      }
      return state.projects[0];
    });
    const config = {
      ...profile,
      projectId: project.id,
      controllerId: 'fixture-controller',
      targets: {
        controller: 'fixture-controller-session',
        executor: 'fixture-executor-session',
        reviewer: 'fixture-reviewer-session',
      },
    };
    if (intakeRecovery) config.targets = persistedIntakeTargets(await store.read(), config) ?? config.targets;
    const adapter = wrapAdapter(await createTimetableIntakeAdapter({ directory: join(isolated, 'simulation') }), config);
    const created = createApp({
      store, port, ownerCode, runWorker: false, onError,
      attachmentStore: createAttachmentStore(join(isolated, 'attachments')),
      intakeConfig: config, intakeAdapter: adapter, intakeRecovery, intakeReadOnly, runIntakeWorker,
    });
    app = created.app;
    await app.listen({ host: '127.0.0.1', port });
    return { ...created, store, config, adapter, async close() {
      try { await app.close(); } finally { await store.close(); }
    } };
  } catch (error) {
    try { await app?.close(); } finally { await store.close(); }
    throw error;
  }
}
