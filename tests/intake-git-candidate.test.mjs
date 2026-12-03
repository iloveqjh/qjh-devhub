import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { createIntakeGitCandidate } from '../src/intake-git-candidate.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('Git records isolated candidate bytes and can reuse the same commit after restart', async (t) => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'DevHub-候选-'));
  t.after(async () => {
    assert.equal(await realpath(directory), directory);
    assert.equal(dirname(directory), parent);
    assert.match(basename(directory), /^DevHub-候选-[a-z0-9]{6}$/i);
    await rm(directory, { recursive: true, force: true });
  });
  const writer = join(directory, '作业目录');
  const git = join(directory, '独立 Git');
  await mkdir(writer);
  const file = join(writer, 'application.mjs');
  const check = join(writer, 'test.mjs');
  await writeFile(file, 'baseline');
  await writeFile(check, 'fixed test');
  const recipe = { editableFiles: ['application.mjs'], protectedFiles: ['test.mjs'] };
  const record = await createIntakeGitCandidate({ directory: git, writer, recipe, initialize: true });
  const input = {
    dispatchId: randomUUID(),
    files: [{ path: 'application.mjs', sha256: sha256('first candidate') }],
  };
  await writeFile(file, 'first candidate');
  const first = await record(input);
  assert.match(first.commit, /^[a-f0-9]{40}$/);
  assert.notEqual(first.commit, first.baseline);

  const reopen = await createIntakeGitCandidate({ directory: git, writer, recipe });
  assert.deepEqual(await reopen(input), first);
  await assert.rejects(reopen({ ...input, files: [{ path: 'application.mjs', sha256: sha256('some other file') }] }),
    /Git candidate and frozen files disagree/);
  await writeFile(file, 'second candidate');
  const second = await reopen({ dispatchId: randomUUID(), files: [{ path: 'application.mjs', sha256: sha256('second candidate') }] });
  assert.notEqual(second.commit, first.commit);
  assert.equal(second.baseline, first.baseline);
});
