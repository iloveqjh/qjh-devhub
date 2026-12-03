import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { loadIntakeRecipe, seedIntakeRecipe } from '../src/intake-recipe.mjs';

const recipe = {
  schemaVersion: 1,
  name: '文档导出验收',
  goal: '空文档导出时生成标题',
  request: { text: '空白导出缺少标题' },
  scope: ['仅修改 export.mjs'],
  criteria: ['导出出现默认标题'],
  checkCommand: 'node --test --test-reporter=tap export.test.mjs',
  templateDirectory: 'files',
  editableFiles: ['export.mjs'],
  protectedFiles: ['export.test.mjs'],
};
const initialSource = 'export const title = "";\n';
const initialCheck = '// Protected test specimen\n';

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'devhub-intake-recipe-'));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(dirname(target), temp);
    assert.match(basename(target), /^devhub-intake-recipe-/);
    await rm(target, { recursive: true, force: true });
  });
  await mkdir(join(root, 'files'));
  await writeFile(join(root, 'files', 'export.mjs'), initialSource);
  await writeFile(join(root, 'files', 'export.test.mjs'), initialCheck);
  return {
    target: join(root, 'workspace'),
    async manifest(values = {}) {
      const path = join(root, 'recipe.json');
      await writeFile(path, JSON.stringify({ ...recipe, ...values }));
      return path;
    },
  };
}

test('an external non-timetable recipe supplies its own request, files and check', async (t) => {
  const input = await fixture(t);
  const loaded = await loadIntakeRecipe(await input.manifest());
  assert.deepEqual(loaded.request, { text: recipe.request.text, aliases: [] });
  assert.deepEqual(loaded.criteria, recipe.criteria);
  assert.equal(loaded.checkCommand, recipe.checkCommand);
  assert.equal(loaded.initialWriterExercise, null);
  assert.equal(await seedIntakeRecipe(loaded, input.target), input.target);
  assert.deepEqual(await readdir(input.target), ['export.mjs', 'export.test.mjs']);
  assert.equal(await readFile(join(input.target, 'export.test.mjs'), 'utf-8'), initialCheck);
  const workspaceSource = join(input.target, 'export.mjs');
  await writeFile(workspaceSource, '// candidate\n');
  await assert.rejects(seedIntakeRecipe(loaded, input.target), (error) => error.code === 'EEXIST');
  assert.equal(await readFile(workspaceSource, 'utf-8'), '// candidate\n');
  assert.equal(await readFile(join(loaded.templateDirectory, 'export.mjs'), 'utf-8'), initialSource);
});

test('template paths cannot escape the recipe or grant write access to a protected file', async (t) => {
  const input = await fixture(t);
  await assert.rejects(loadIntakeRecipe(await input.manifest({ templateDirectory: '../files' })), /templateDirectory/);
  await assert.rejects(loadIntakeRecipe(await input.manifest({ editableFiles: ['../export.mjs'] })), /template file paths/);
  await assert.rejects(loadIntakeRecipe(await input.manifest({ editableFiles: ['EXPORT.TEST.MJS'] })), /template file paths/);
});
