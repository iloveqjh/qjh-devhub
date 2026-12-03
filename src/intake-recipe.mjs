import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const relativePath = /^[A-Za-z0-9_-]+(?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?(?:\/[A-Za-z0-9_-]+(?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?)*$/;
const command = /^[A-Za-z0-9_.-]+(?: [A-Za-z0-9_.\/=-]+)*$/;
const cleanText = (value, maximum) => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= maximum;

function textList(value, count, length) {
  return Array.isArray(value) && value.length > 0 && value.length <= count &&
    value.every((item) => cleanText(item, length)) && new Set(value).size === value.length;
}

function requireManifest(condition, field) {
  if (!condition) throw new Error('交付样例配置不符合约定：' + field);
}

async function fileIsLocal(base, file) {
  const absolute = join(base, file);
  if ((await realpath(absolute)) !== absolute || !(await lstat(absolute)).isFile()) {
    throw new Error('交付样例文件必须位于样例目录：' + file);
  }
  return absolute;
}

export async function loadIntakeRecipe(manifestPath) {
  const manifest = await realpath(resolve(manifestPath));
  const raw = JSON.parse(await readFile(manifest, 'utf-8'));
  requireManifest(raw?.schemaVersion === 1, 'schemaVersion');
  requireManifest(cleanText(raw.name, 160) && cleanText(raw.goal, 160), 'name and goal');
  requireManifest(cleanText(raw.request?.text, 500) &&
    (raw.request.aliases == null || textList(raw.request.aliases, 20, 500)), 'request');
  requireManifest(textList(raw.scope, 12, 160) && textList(raw.criteria, 30, 180), 'scope and criteria');
  requireManifest(cleanText(raw.checkCommand, 300) && command.test(raw.checkCommand), 'checkCommand');
  requireManifest(raw.initialWriterExercise == null || cleanText(raw.initialWriterExercise, 6000), 'initialWriterExercise');
  requireManifest(typeof raw.templateDirectory === 'string' && relativePath.test(raw.templateDirectory), 'templateDirectory');

  const { editableFiles, protectedFiles } = raw;
  requireManifest(textList(editableFiles, 20, 160) && textList(protectedFiles, 40, 160), 'template files');
  const files = [...editableFiles, ...protectedFiles];
  requireManifest(files.every((file) => relativePath.test(file)) && new Set(files.map((file) => file.toLowerCase())).size === files.length,
    'template file paths');

  const templateDirectory = join(dirname(manifest), raw.templateDirectory);
  requireManifest(await realpath(templateDirectory) === templateDirectory, 'template directory path');
  await Promise.all(files.map((file) => fileIsLocal(templateDirectory, file)));

  const { name, goal, scope, criteria, checkCommand, initialWriterExercise = null } = raw;
  const request = { text: raw.request.text, aliases: raw.request.aliases ?? [] };
  return { name, goal, request, scope, criteria, checkCommand, templateDirectory, editableFiles, protectedFiles, initialWriterExercise };
}

export async function seedIntakeRecipe(recipe, directory) {
  if (!isAbsolute(directory)) throw new Error('交付样例需要独立的绝对目录。');
  // Creating without recursive mode rejects a preexisting project, including junctions.
  await mkdir(directory);
  for (const file of [...recipe.editableFiles, ...recipe.protectedFiles]) {
    const source = await fileIsLocal(recipe.templateDirectory, file);
    const target = join(directory, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, await readFile(source), { flag: 'wx' });
  }
  return directory;
}
