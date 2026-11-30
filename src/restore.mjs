import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAttachmentStore } from './attachments.mjs';
import { createStore, emptyState, restoreBackup } from './store.mjs';

async function restore() {
  const [file, target] = process.argv.slice(2);
  if (!file || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(target ?? '')) {
    throw new Error('用法：npm run restore -- <备份 JSON> <新本机实例名称>');
  }
  const repository = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const rootPath = join(repository, '.devhub');
  const source = resolve(file);
  const details = await stat(source);
  if (!details.isFile() || details.size > 50 * 1024 * 1024) throw new Error('备份必须是 50 MiB 以内的文件。');
  const contents = await readFile(source);
  if (contents.length > 50 * 1024 * 1024) throw new Error('备份超过 50 MiB。');
  const backup = JSON.parse(contents);
  const imported = emptyState();
  restoreBackup(imported, backup);
  await mkdir(rootPath, { recursive: true });
  const dataRoot = await realpath(rootPath);
  if (dirname(dataRoot) !== repository || basename(dataRoot) !== '.devhub') throw new Error('本机数据目录必须实际位于此仓库内。');
  const directory = join(dataRoot, target);
  if (existsSync(directory) || existsSync(`${directory}.lock`)) throw new Error('目标实例已存在或被锁定，请选择新名称。');
  const staging = await mkdtemp(join(dataRoot, '.restore-'));
  let completed = false;
  try {
    const attachments = createAttachmentStore(join(staging, 'attachments'));
    const files = new Map((backup.files ?? []).map((entry) => [entry.id, entry.base64]));
    for (const metadata of imported.attachments) await attachments.importArchive(metadata, files.get(metadata.id));
    const store = await createStore({ directory: staging });
    let result;
    try { ({ result } = await store.mutate((state) => restoreBackup(state, backup))); }
    finally { await store.close(); }
    if (existsSync(directory) || existsSync(`${directory}.lock`)) throw new Error('恢复期间目标已被其他流程占用。');
    await rename(staging, directory);
    completed = true;
    console.log(JSON.stringify(result, null, 2));
    console.log(`恢复完成。开发终端设置 DEVHUB_DATA 为 ${directory} 并运行 npm start。`);
  } finally {
    if (!completed && dirname(staging) === dataRoot && basename(staging).startsWith('.restore-')) {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

restore().catch((error) => { console.error(error.message); process.exitCode = 1; });
