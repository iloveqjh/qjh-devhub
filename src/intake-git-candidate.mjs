import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const sha = /^[a-f0-9]{40}$/;
const fingerprint = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Keep the metadata outside the role workspaces. Only the fixed host-side
// command below stages files and writes commits. No remotes or hooks are used.
export async function createIntakeGitCandidate({ directory, writer, recipe, initialize }) {
  if (relative(directory, writer) === '' || await realpath(writer) !== writer) throw new Error('Invalid Git pilot paths.');
  const emptyConfig = join(dirname(directory), 'git-isolation.conf');
  const hooks = join(dirname(directory), 'git-empty-hooks');
  if (initialize) {
    await writeFile(emptyConfig, '', { flag: 'wx' });
    await mkdir(hooks);
  }
  const config = await lstat(emptyConfig);
  if (!config.isFile() || config.nlink !== 1 || config.size || await realpath(emptyConfig) !== emptyConfig ||
      !(await lstat(hooks)).isDirectory() || await realpath(hooks) !== hooks) {
    throw new Error('Git isolation metadata is invalid.');
  }
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(environment, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_SYSTEM: emptyConfig });
  const command = (args) => runFile('git', args, {
    cwd: writer, env: environment, windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024, encoding: 'buffer',
  });
  const run = (...args) => command([
    '--git-dir', directory, '--work-tree', writer, '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + hooks,
    '-c', 'user.name=DevHub synthetic pilot', '-c', 'user.email=devhub-pilot@example.invalid',
    '-c', 'commit.gpgsign=false', ...args,
  ]);
  const text = async (...args) => (await run(...args)).stdout.toString('utf8').trim();
  if (initialize) {
    await mkdir(directory);
    await command(['init', '--bare', '--template=', directory]);
  }
  if (await realpath(directory) !== directory) throw new Error('Git metadata escaped the pilot directory.');
  if (initialize) {
    await run('add', '--', ...recipe.editableFiles, ...recipe.protectedFiles);
    await run('commit', '-m', 'Synthetic fixture baseline');
  }
  const baseline = await text('rev-list', '--max-parents=0', 'HEAD');
  if (!sha.test(baseline)) throw new Error('Missing isolated Git baseline.');
  return async ({ dispatchId, files }) => {
    await run('add', '--', ...recipe.editableFiles);
    const staged = await text('diff', '--cached', '--name-only', '--no-renames', '--');
    if (staged.split(/\r?\n/).filter(Boolean).some((file) => !recipe.editableFiles.includes(file))) {
      throw new Error('The staging area contains a file outside the synthetic edit scope.');
    }
    if (staged) await run('commit', '-m', 'Synthetic delivery ' + dispatchId);
    const commit = await text('rev-parse', 'HEAD');
    if (!sha.test(commit)) throw new Error('Missing isolated candidate commit.');
    const changed = await text('diff', '--name-only', '--no-renames', baseline, commit, '--');
    if (changed.split(/\r?\n/).filter(Boolean).some((file) => !recipe.editableFiles.includes(file))) {
      throw new Error('The recorded commit exceeds the synthetic project scope.');
    }
    for (const file of files) {
      const actual = (await run('cat-file', 'blob', commit + ':' + file.path)).stdout;
      if (fingerprint(actual) !== file.sha256) throw new Error('Git candidate and frozen files disagree.');
    }
    return { commit, baseline };
  };
}
