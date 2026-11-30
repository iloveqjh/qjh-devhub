import { mkdir, realpath, lstat, readFile, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { command, directoryFingerprint, requireSuccess, sha256, withWindowsInstance } from './verify-release-instance.mjs';

const archiveTool = fileURLToPath(new URL('./verify-release-archive.py', import.meta.url));
const repository = fileURLToPath(new URL('../', import.meta.url));
const checksum = /^[\da-f]{64}$/;
const releaseVersion = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const textEvidence = Buffer.from('Synthetic Windows release rehearsal.\nA: one row. B: one row.\n', 'utf8');
const environment = 'isolated-windows-release-rehearsal';
let canonical, digest;

function require(condition, message) {
  if (!condition) throw new Error(message);
}

async function regularFile(path) {
  require((await lstat(path)).isFile(), 'Expected a regular verification input file.');
  return path;
}

function checkArtifact(artifact, version, label) {
  require(artifact && artifact.filename === `DevHub-${version}-Windows-源码安装包.zip` &&
    Number.isSafeInteger(artifact.size) && artifact.size > 0 && checksum.test(artifact.sha256),
  `${label} is missing its filename, length, or SHA-256.`);
}

function checkManifest(manifest) {
  const previous = manifest?.previous;
  require(manifest?.schemaVersion === 1 && manifest.product === 'DevHub' &&
    releaseVersion.test(manifest.version) && releaseVersion.test(previous?.version) && manifest.version !== previous.version,
  'Expected a DevHub release manifest with distinct candidate and previous versions.');
  const format = manifest.source?.objectFormat;
  const gitObject = format === 'sha256' ? checksum : /^[\da-f]{40}$/;
  require(['sha1', 'sha256'].includes(format) && gitObject.test(manifest.source.commit) && gitObject.test(manifest.source.tree) &&
    checksum.test(manifest.lockfileSha256), 'The release manifest is missing Git or dependency identity.');
  require(Number.isInteger(previous.backupSchemaVersion) && previous.backupSchemaVersion >= 5 && manifest.backupSchemaVersion === previous.backupSchemaVersion + 1, 'Expected a supported upgrade with adjacent backup schemas.');
  checkArtifact(manifest.artifact, manifest.version, 'Candidate');
  checkArtifact(previous, previous.version, 'Previous release');
  require(manifest.artifact.sha256 !== previous.sha256 && manifest.artifact.root === `DevHub-${manifest.version}` &&
    Array.isArray(manifest.artifact.entries) && manifest.artifact.entries.length > 0 &&
    manifest.artifact.entries.every((entry) => entry && typeof entry.path === 'string' &&
      Number.isSafeInteger(entry.size) && entry.size >= 0 && checksum.test(entry.sha256)),
  'The manifest does not specify a complete candidate entry list.');
}

async function isolatedOutput(path) {
  const parent = await realpath(dirname(path));
  const output = join(parent, basename(path));
  const fromRepository = relative(await realpath(repository), output);
  const withinRepository = fromRepository === '' || (!isAbsolute(fromRepository) &&
    fromRepository !== '..' && !fromRepository.startsWith(`..${sep}`));
  require(!withinRepository && !output.split(sep).some((segment) => /^\.(?:devhub|git)$/i.test(segment)),
    'Select a new verification directory outside the source repository and DevHub workspaces.');
  await mkdir(output);
  return output;
}

async function preparedPackage(root, expected, lockfileSha256) {
  for (const path of ['package.json', 'package-lock.json', '启动工作台.cmd', 'scripts/windows.cmd', 'scripts/setup.mjs',
    'src/server.mjs', 'src/restore.mjs']) await regularFile(join(root, path));
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const lockBytes = await readFile(join(root, 'package-lock.json'));
  const lock = JSON.parse(lockBytes);
  require(metadata.name === 'devhub-local' && metadata.version === expected && lock.version === expected &&
    lock.packages?.['']?.version === expected, 'The extracted package and lockfile versions differ from the manifest.');
  require(!lockfileSha256 || sha256(lockBytes) === lockfileSha256, 'The candidate lockfile SHA-256 differs from the manifest.');
}

async function webFingerprint(api, root) {
  const health = await api.json('/healthz');
  require(health.app === 'devhub' && health.status === 'ok', 'The isolated instance is not ready.');
  const dist = join(root, 'dist', 'web');
  const installedIndex = await readFile(join(dist, 'index.html'));
  const servedIndex = Buffer.from(await (await api.request('/')).arrayBuffer());
  require(installedIndex.equals(servedIndex), 'The startup page does not match the installed candidate build.');
  const matches = [...installedIndex.toString('utf8').matchAll(/(?:src|href)="(\/?assets\/[A-Za-z0-9_.-]+\.(?:js|css))"/g)]
    .map((match) => match[1].replace(/^\//, ''));
  require(matches.some((path) => path.endsWith('.js')) && matches.some((path) => path.endsWith('.css')),
    'The installed page is missing expected script or stylesheet assets.');
  const assets = [];
  for (const path of new Set(matches)) {
    const bytes = await readFile(join(dist, path));
    const http = await api.request('/' + path);
    require(bytes.equals(Buffer.from(await http.arrayBuffer())), `The served resource differs from the exact extracted package: ${path}`);
    assets.push({ path, sha256: sha256(bytes) });
  }
  await api.login();
  return { indexSha256: sha256(installedIndex), assets };
}

async function seedPrevious(api) {
  const project = await api.action('project.create', { name: '合成账单整理器 · 升级演练' });
  const criterion = 'Distinct synthetic rows remain visible.';
  const task = await api.action('task.create', { projectId: project.id, title: '核对两笔等额异号的合成账单', criteria: [criterion],
    criterionRules: [{ criterion, source: 'owner_observation', environment, requiresAttachment: true }] });
  await api.action('task.confirm', { id: task.id, expectedRevision: task.revision });
  const handoff = await api.action('handoff.create', { taskId: task.id });
  const report = await api.action('delivery.submit', { handoffId: handoff.id, taskId: task.id, projectId: project.id,
    revision: handoff.revision, inputDigest: handoff.inputDigest, reportId: 'release-rehearsal',
    summary: 'Synthetic evidence for isolated release verification.',
    artifact: { kind: 'build_digest', label: 'synthetic-fixture', sha256: sha256(textEvidence) } });
  const candidate = await api.action('candidate.create', { deliveryId: report.id });
  const observation = await api.action('evidence.add', { candidateId: candidate.id, criterion, environment,
    result: 'pass', notes: 'Both synthetic rows were present.' });
  const upload = await api.json(`/api/evidence/${observation.id}/attachments`,
    { filename: 'synthetic-observation.txt', contentType: 'text/plain', base64: textEvidence.toString('base64') }, 201);
  const digest = upload.state.candidates.find((item) => item.id === candidate.id).gate.digest;
  const accepted = await api.action('candidate.decide', {
    id: candidate.id, decision: 'accept', expectedGateDigest: digest, reason: 'Synthetic Owner acceptance for release rehearsal.',
  });
  await api.action('grant.create', { handoffId: handoff.id });
  return { project, task, handoff, report, accepted, observation, attachment: upload.result };
}

async function checkPreviousData(api, seeded, expectNoGrants) {
  const state = await api.json('/api/state');
  require(!state.codexEnabled && !state.modelEnabled && state.runs?.length === 0 && state.codexRuns?.length === 0,
    'An automation provider or execution was present in the isolated instance.');
  require(!expectNoGrants || state.grants?.length === 0, 'A previous grant survived restoration.');
  const candidate = state.candidates.find((item) => item.id === seeded.accepted.id);
  require(state.projects.some((item) => item.id === seeded.project.id) &&
    state.tasks.some((item) => item.id === seeded.task.id && item.projectId === seeded.project.id && item.status === 'accepted') &&
    state.deliveries.some((item) => item.id === seeded.report.id && item.handoffId === seeded.handoff.id) &&
    candidate?.status === 'accepted' && candidate.revision === seeded.accepted.revision &&
    canonical(candidate.decisions) === canonical(seeded.accepted.decisions) &&
    state.evidence.some((item) => item.id === seeded.observation.id && item.candidateId === candidate.id) &&
    state.attachments.some((item) => item.id === seeded.attachment.id && item.evidenceId === seeded.observation.id),
  'The synthetic previous release records or original Owner decision did not restore.');
  const attachmentPath = `/api/attachments/${seeded.attachment.id}`;
  const attachment = Buffer.from(await (await api.request(attachmentPath)).arrayBuffer());
  require(attachment.equals(textEvidence) && sha256(attachment) === seeded.attachment.sha256, 'The restored evidence bytes differ from the original.');
  return { attachmentSha256: sha256(attachment), preservedOwnerDecision: true };
}

async function saveBackup(api, schemaVersion, target) {
  const bytes = Buffer.from(await (await api.request('/api/backup')).arrayBuffer());
  const backup = JSON.parse(bytes);
  require(backup.schemaVersion === schemaVersion && backup.sha256 === digest({ state: backup.state, files: backup.files }) &&
    backup.state.grants?.length === 0 && backup.files?.length === 1 &&
    Buffer.from(backup.files[0].base64, 'base64').equals(textEvidence),
  'The authenticated backup schema, payload digest, attachment, or grant filtering is incorrect.');
  await writeFile(target, bytes, { flag: 'wx' });
  return { backup, report: { schemaVersion, file: basename(target), sha256: sha256(bytes), payloadSha256: backup.sha256 } };
}

function restore(root, backup, label) {
  return command(process.execPath, ['src/restore.mjs', backup, label], root);
}

async function ensureAbsent(path) {
  try { await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('A rejected recovery created its final directory.');
}

async function verifyRelease(options, report, output) {
  async function step(id, nextAction, action) {
    try { report.steps.push({ id, status: 'passed', details: await action() }); }
    catch (error) {
      let reason = error.message;
      for (const [path, label] of [[output, '<verification>'], [repository, '<source>'], [process.env.USERPROFILE, '<user>']]) {
        if (path) reason = reason.replaceAll(path, label).replaceAll(path.replaceAll(sep, '/'), label);
      }
      report.steps.push({ id, status: 'failed', reason, nextAction });
      throw error;
    }
  }

  let manifest;
  let candidate, previous;
  const fromArchive = async (archive, name) => {
    const folder = join(output, name);
    const result = requireSuccess(await command('python.exe', [archiveTool, options.manifest, archive, folder, name], output), name);
    const extracted = JSON.parse(result.stdout);
    return { ...extracted, root: join(folder, extracted.root) };
  };

  await step('package-integrity', 'Recreate the candidate manifest and package or select the verified previous release.', async () => {
    for (const path of [options.manifest, options.package, options.previous]) await regularFile(path);
    const manifestBytes = await readFile(options.manifest);
    manifest = JSON.parse(manifestBytes);
    checkManifest(manifest);
    report.manifestSha256 = sha256(manifestBytes);
    report.candidate = { version: manifest.version, commit: manifest.source.commit, tree: manifest.source.tree, sha256: manifest.artifact.sha256 };
    report.previous = { version: manifest.previous.version, sha256: manifest.previous.sha256 };
    // Give both archive readers the same immutable input that this report hashed.
    options.manifest = join(output, 'manifest.json');
    await writeFile(options.manifest, manifestBytes, { flag: 'wx' });
    candidate = await fromArchive(options.package, 'candidate');
    previous = await fromArchive(options.previous, 'previous');
    await preparedPackage(candidate.root, manifest.version, manifest.lockfileSha256);
    await preparedPackage(previous.root, manifest.previous.version);
    return { candidateEntries: candidate.entries, previousEntries: previous.entries };
  });

  const instance = (root, data, name, perform) => withWindowsInstance({ root, data, marker: join(output, name + '.stop') }, perform);
  await step('candidate-clean-install', 'Check Node/npm and the dependency source, then restart in a fresh verification directory.', async () => {
    requireSuccess(await command('cmd.exe', ['/d', '/c', '安装或修复.cmd <nul'], candidate.root), 'Candidate setup');
    requireSuccess(await command('cmd.exe', ['/d', '/c', '检查安装.cmd <nul'], candidate.root), 'Candidate doctor');
    report.runtime.npm = requireSuccess(await command('cmd.exe', ['/d', '/c', 'npm.cmd', '--version'], candidate.root), 'npm version').stdout.trim();
    ({ canonical, digest } = await import(pathToFileURL(join(candidate.root, 'src', 'store.mjs')).href));
    const verified = requireSuccess(await command('cmd.exe', ['/d', '/c', 'npm.cmd', 'run', 'verify'], candidate.root), 'Packaged verification');
    const testCount = Number(/\btests\s+(\d+)/.exec(verified.stdout)?.[1]);
    require(testCount > 0, 'Packaged verification did not report any tests.');
    const startup = await instance(candidate.root, join(candidate.root, '.devhub', 'fresh'), 'candidate-fresh', async (api) => {
      const web = await webFingerprint(api, candidate.root);
      const state = await api.json('/api/state');
      require(state.projects.length === 0 && !state.modelEnabled && !state.codexEnabled, 'The candidate created a non-empty or model-enabled workspace.');
      return web;
    });
    return { packagedTests: testCount, productionBuildExitCode: verified.code, startup };
  });

  const oldData = join(previous.root, '.devhub', 'previous-original');
  const from = manifest.previous.backupSchemaVersion;
  const to = manifest.backupSchemaVersion;
  const oldBackup = join(output, 'previous-v' + from + '.json');
  let seeded;
  let oldFingerprint;
  await step('previous-install-and-v' + from + '-backup', 'Keep the previous data unchanged and verify the exact previous ZIP and its backup again.', async () => {
    requireSuccess(await command('cmd.exe', ['/d', '/c', '安装或修复.cmd <nul'], previous.root), 'Previous setup');
    const details = await instance(previous.root, oldData, 'previous-seed', async (api) => {
      const startup = await webFingerprint(api, previous.root);
      seeded = await seedPrevious(api);
      await checkPreviousData(api, seeded, false);
      const saved = await saveBackup(api, from, oldBackup);
      return { startup, backup: saved.report, attachmentSha256: seeded.attachment.sha256 };
    });
    oldFingerprint = sha256(canonical(await directoryFingerprint(oldData)));
    return { ...details, preservedDataSha256: oldFingerprint };
  });

  const upgradeData = join(candidate.root, '.devhub', 'upgraded-from-v' + from);
  const goodBackup = join(output, 'upgraded-v' + to + '.json');
  let good;
  let written;
  let pausedTask, historicalRelease;
  function checkNewRecords(state) {
    if (!pausedTask) return {};
    require(state.tasks.find(task => task.id === pausedTask.id)?.activity === 'paused' &&
      state.releases.some(item => item.id === historicalRelease.id && item.projectId === written.id &&
        item.candidateId === null && item.runningVersion === 'synthetic-0.5.1'),
    'The paused task or sourced release history was lost after upgrade.');
    return { pausedTaskPreserved: true, historicalReleasePreserved: true };
  }
  await step('upgrade-v' + from + '-to-v' + to, 'Use the old program with its untouched data while diagnosing the failed upgrade.', async () => {
    requireSuccess(await restore(candidate.root, oldBackup, 'upgraded-from-v' + from), 'Restore the previous backup into the candidate');
    await instance(candidate.root, upgradeData, 'upgrade-write', async (api) => {
      await webFingerprint(api, candidate.root);
      await checkPreviousData(api, seeded, true);
      written = await api.action('project.create', { name: '合成账单 · 升级后的新增记录' });
      if (to >= 7) {
        const task = await api.action('task.create', { projectId: written.id, title: '核对旧账单记录', criteria: ['按不同流水号列出'] });
        pausedTask = await api.action('task.activity', { id: task.id, activity: 'paused', expectedManagementRevision: 0, expectedRevision: task.revision });
        historicalRelease = await api.action('release.observe', { projectId: written.id, environment: 'isolated-bill-rehearsal', outcome: 'published',
          observedAt: '2026-01-15T00:00:00.000Z', sourceRef: 'synthetic-release-log', notes: '合成现场记录，未留存候选。', runningVersion: 'synthetic-0.5.1' });
      }
    });
    return instance(candidate.root, upgradeData, 'upgrade-restart', async (api) => {
      const startup = await webFingerprint(api, candidate.root);
      const proof = await checkPreviousData(api, seeded, true);
      const state = await api.json('/api/state');
      require(state.projects.some((item) => item.id === written.id), 'The upgrade marker was lost after a full process restart.');
      good = await saveBackup(api, to, goodBackup);
      return { startup, ...proof, ...checkNewRecords(state), backup: good.report, markerAfterProcessRestart: true };
    });
  });

  await step('reject-corrupt-v' + to, 'Keep the complete new-format backup and investigate why a corrupt attachment did not fail safely.', async () => {
    const corrupted = structuredClone(good.backup);
    const bytes = Buffer.from(corrupted.files[0].base64, 'base64');
    bytes[0] = 0x58;
    corrupted.files[0].base64 = bytes.toString('base64');
    corrupted.sha256 = digest({ state: corrupted.state, files: corrupted.files });
    const brokenBackup = join(output, 'corrupt-attachment-v' + to + '.json');
    await writeFile(brokenBackup, JSON.stringify(corrupted), { flag: 'wx' });
    const result = await restore(candidate.root, brokenBackup, 'fault-corrupt-attachment');
    require(Number.isInteger(result.code) && result.code !== 0 && result.stderr.includes('备份附件的大小、摘要或格式不符'),
      'The corrupt backup attachment was not refused by the attachment validator.');
    await ensureAbsent(join(candidate.root, '.devhub', 'fault-corrupt-attachment'));
    await ensureAbsent(join(candidate.root, '.devhub', 'fault-corrupt-attachment.lock'));
    return { outerDigestRecalculated: true, sameLength: bytes.length === textEvidence.length,
      rejectedAtAttachment: true, exitCode: result.code, finalTargetCreated: false };
  });

  await step('previous-program-rollback', 'Keep both versions of the data and use only a backup readable by the selected program.', async () => {
    const bad = await restore(previous.root, goodBackup, 'reject-new-schema');
    require(Number.isInteger(bad.code) && bad.code !== 0 && bad.stderr.includes('备份格式、版本或摘要校验失败'),
      'The previous program did not refuse the unsupported new-format backup.');
    await ensureAbsent(join(previous.root, '.devhub', 'reject-new-schema'));
    require(sha256(canonical(await directoryFingerprint(oldData))) === oldFingerprint,
      'The previous program data changed before rollback.');
    const marker = await instance(previous.root, oldData, 'rollback-write', async (api) => {
      await webFingerprint(api, previous.root);
      await checkPreviousData(api, seeded, false);
      const state = await api.json('/api/state');
      require(!state.projects.some((item) => item.id === written.id), 'The previous program was paired with the upgraded data.');
      return api.action('project.create', { name: 'Synthetic rollback persistence marker' });
    });
    await instance(previous.root, oldData, 'rollback-restart', async (api) => {
      await webFingerprint(api, previous.root);
      require((await api.json('/api/state')).projects.some((item) => item.id === marker.id), 'The previous program could not write and reopen its own data.');
    });
    return { unsupportedSchemaExitCode: bad.code, previousDataWasUnchanged: true, previousReadWriteRestart: true };
  });

  await step('restore-good-v' + to, 'Keep the verified new-format backup, then inspect the new candidate restoration in a fresh directory.', async () => {
    requireSuccess(await restore(candidate.root, goodBackup, 'recovered-complete-v' + to), 'Recover complete backup into a third data instance');
    const data = join(candidate.root, '.devhub', 'recovered-complete-v' + to);
    return instance(candidate.root, data, 'recover-complete', async (api) => {
      await webFingerprint(api, candidate.root);
      const proof = await checkPreviousData(api, seeded, true);
      const state = await api.json('/api/state');
      require(state.projects.some((item) => item.id === written.id), 'The complete backup recovery lost post-upgrade data.');
      return { ...proof, ...checkNewRecords(state), postUpgradeMarkerRecovered: true };
    });
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: 'string' }, package: { type: 'string' }, previous: { type: 'string' }, output: { type: 'string' },
  } });
  require(process.platform === 'win32', 'This release verifier runs the actual Windows launcher.');
  const options = {};
  for (const name of ['manifest', 'package', 'previous', 'output']) {
    require(isAbsolute(values[name] ?? ''), `Supply an absolute --${name} path.`);
    options[name] = resolve(values[name]);
  }
  const output = await isolatedOutput(options.output);
  const report = { schemaVersion: 1, status: 'failed', environment,
    runtime: { platform: process.platform, windowsRelease: release(), arch: process.arch, node: process.version }, steps: [] };
  try {
    await verifyRelease(options, report, output);
    report.status = 'passed';
  } catch (error) {
    process.exitCode = 1;
    console.error(error.message);
  } finally {
    await writeFile(join(output, 'verification.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(`Release verification ${report.status}: ${join(output, 'verification.json')}`);
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
