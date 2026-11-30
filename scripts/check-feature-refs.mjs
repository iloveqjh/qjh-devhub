import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDeliveryFields } from '../src/delivery-json.mjs';

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const alias = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const blobLimit = 8 * 1024 * 1024;
const usage = '用法：node scripts/check-feature-refs.mjs <地图.json> [第二批.json ...] --repo 别名=仓库根目录 [--default-repo 仓库根目录]';
const skipped = reason => ({ status: 'unchecked', reason });
const invalid = reason => ({ status: 'invalid', reason });

function git(directory, args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  const run = spawnSync('git', ['--no-lazy-fetch', '--no-replace-objects', '--literal-pathspecs', '-C', directory, ...args], {
    env: { ...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' }, input,
    windowsHide: true, maxBuffer: blobLimit + 2 * 1024 * 1024,
  });
  if (run.error) throw new Error('本机 Git 调用失败，请检查 Git 安装和仓库可读性。');
  return run.status === 0 ? run.stdout : null;
}

function inspectText(bytes) {
  if (!isUtf8(bytes) || /[\x00-\x08\x0b\x0e-\x1f]/.test(bytes.toString('latin1'))) return skipped('非 UTF-8 文本或含二进制控制字符');
  if (bytes.subarray(0, 46).toString('ascii').startsWith('version https://git-lfs.github.com/spec/v1')) return skipped('Git LFS 指针');
  let lines = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13 || (bytes[i] === 10 && bytes[i - 1] !== 13)) lines++;
  }
  if (bytes.length && bytes.at(-1) !== 10 && bytes.at(-1) !== 13) lines++;
  return { lines };
}

function inspectBlobs(directory, sizes) {
  const inspected = new Map();
  let batch = [], total = 0;
  function flush() {
    if (!batch.length) return;
    const output = git(directory, ['cat-file', '--batch'], batch.join('\n') + '\n');
    let at = 0;
    for (const id of batch) {
      const eol = output?.indexOf(10, at) ?? -1;
      const header = eol < 0 ? '' : output.toString('ascii', at, eol);
      at = eol + 1;
      if (header !== id + ' blob ' + sizes.get(id)) {
        if (output && header !== id + ' missing') throw new Error('Git blob 响应不完整，无法核对。');
        inspected.set(id, skipped('本机缺少 blob'));
        continue;
      }
      const end = at + sizes.get(id);
      if (output[end] !== 10) throw new Error('Git blob 响应不完整，无法核对。');
      inspected.set(id, inspectText(output.subarray(at, end)));
      at = end + 1;
    }
    batch = [];
    total = 0;
  }
  for (const [id, size] of sizes) {
    if (size > blobLimit) { inspected.set(id, skipped('单个 blob 超过 8 MiB')); continue; }
    if (batch.length >= 500 || total + size > blobLimit) flush();
    batch.push(id);
    total += size;
  }
  flush();
  return inspected;
}

function checkRepo(directory, rows) {
  const prefix = git(directory, ['rev-parse', '--show-prefix']);
  if (!prefix || prefix.toString().trim()) throw new Error('显式映射的目录必须是可读的 Git 仓库根目录，请同时检查 Git 是否支持 --no-lazy-fetch。');
  const commits = new Map();
  for (const row of rows) {
    if (!commits.has(row.gitRef)) commits.set(row.gitRef, []);
    commits.get(row.gitRef).push(row);
  }
  const types = git(directory, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], [...commits.keys()].join('\n') + '\n');
  if (!types) throw new Error('无法读取 Git 对象索引。');
  const localCommits = new Set(types.toString('ascii').trim().split('\n').filter(line => line.endsWith(' commit')).map(line => line.split(' ')[0]));
  const sizes = new Map();
  for (const [ref, group] of commits) {
    if (!localCommits.has(ref)) {
      for (const row of group) Object.assign(row, skipped('本地没有对应的 commit 对象'));
      continue;
    }
    const byPath = new Map();
    for (const row of group) {
      if (!byPath.has(row.path)) byPath.set(row.path, []);
      byPath.get(row.path).push(row);
    }
    // Bound argv on Windows; pathspecs are literal and confined to this commit's tree.
    const paths = [...byPath.keys()];
    for (let i = 0; i < paths.length; i += 24) {
      const part = paths.slice(i, i + 24);
      const result = git(directory, ['ls-tree', '--full-tree', '-ltz', ref, '--', ...part]);
      const entries = new Map();
      for (const record of result?.toString('utf8').split('\0') ?? []) {
        if (!record) continue;
        const tab = record.indexOf('\t');
        entries.set(record.slice(tab + 1), record.slice(0, tab).trim().split(/\s+/));
      }
      for (const path of part) {
        const entry = entries.get(path);
        let summary;
        if (!result) summary = skipped('本机无法完整读取提交树');
        else if (!entry) summary = invalid('指定提交中不存在该路径');
        else if (!['100644', '100755'].includes(entry[0]) || entry[1] !== 'blob') summary = skipped('目录、符号链接或子模块');
        else if (!/^\d+$/.test(entry[3])) summary = skipped('本机缺少 blob');
        else {
          summary = { blob: entry[2] };
          sizes.set(entry[2], Number(entry[3]));
        }
        for (const row of byPath.get(path)) Object.assign(row, summary);
      }
    }
  }
  const files = inspectBlobs(directory, sizes);
  for (const row of rows) {
    if (!row.blob) continue;
    const result = files.get(row.blob);
    Object.assign(row, result);
    if (result.status) continue;
    Object.assign(row, (row.lineEnd ?? row.lineStart ?? 0) > result.lines ? invalid('行号超出该提交文件的实际行数') : { status: 'verified' });
  }
}

export async function checkFeatureRefs(paths, repositories) {
  const references = [], grouped = new Map();
  let nodes = 0;
  for (const [i, file] of paths.entries()) {
    if ((await stat(file)).size > 4 * 1024 * 1024) throw new Error('单批地图 JSON 超过 4 MiB，请按模块分批。');
    const source = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    let map;
    try { map = JSON.parse(source); } catch { throw new Error('地图 JSON 无法解析，请检查第 ' + (i + 1) + ' 批。'); }
    checkDeliveryFields(source);
    if (map?.schemaVersion !== 1 || !Array.isArray(map.features) || !map.features.length) throw new Error('地图需要 schemaVersion 1 和非空 features 数组。');
    for (const feature of map.features) {
      if (!alias.test(typeof feature?.key === 'string' ? feature.key : '') || !Array.isArray(feature.code ?? [])) throw new Error('地图节点 key 或 code 列表无效。');
      nodes++;
      for (const link of feature.code ?? []) {
        if (!link || typeof link !== 'object' || Array.isArray(link)) throw new Error('代码位置需要对象。');
        if ((link.gitRef != null && typeof link.gitRef !== 'string') ||
            (link.repository != null && (typeof link.repository !== 'string' || (link.repository && !alias.test(link.repository))))) {
          throw new Error('Git 提交和仓库别名格式无效。');
        }
        const row = { batch: i + 1, key: feature.key, repository: link.repository ?? '', gitRef: link.gitRef?.toLowerCase() ?? '',
          path: typeof link.path === 'string' ? link.path.replaceAll('\\', '/') : '', lineStart: link.lineStart ?? null, lineEnd: link.lineEnd ?? null };
        references.push(row);
        if (row.path.length > 300 || row.path.split('/').some(p => !p || p === '.' || p === '..' || /[:<>"|?*\x00-\x1f]|[. ]$/.test(p))) Object.assign(row, invalid('仓库内相对路径无效'));
        else if ([row.lineStart,row.lineEnd].some(n => n !== null && (!Number.isSafeInteger(n) || n < 1)) || (row.lineEnd !== null && (row.lineStart === null || row.lineEnd < row.lineStart))) Object.assign(row, invalid('行号范围无效'));
        else if (!row.gitRef) Object.assign(row, skipped('未固定 Git 提交'));
        else if (!sha.test(row.gitRef)) Object.assign(row, invalid('需要完整的 Git 提交 SHA'));
        else if (!repositories.has(row.repository)) Object.assign(row, skipped('仓库别名未显式映射'));
        else {
          const dir = repositories.get(row.repository);
          if (!grouped.has(dir)) grouped.set(dir, []);
          grouped.get(dir).push(row);
        }
      }
    }
  }
  for (const [dir, rows] of grouped) checkRepo(dir, rows);
  const totals = { manifests: paths.length, nodes, references: references.length, verified: 0, invalid: 0, unchecked: 0 };
  for (const row of references) totals[row.status]++;
  return { schemaVersion: 1, status: totals.invalid ? 'failed' : (totals.unchecked || !totals.references) ? 'incomplete' : 'passed', totals, references };
}

async function main(args) {
  if (args.includes('--help')) { console.log(usage); return; }
  const paths = [], repos = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag !== '--repo' && flag !== '--default-repo') {
      if (flag.startsWith('-')) throw new Error(usage);
      paths.push(flag);
      continue;
    }
    const value = args[++i] ?? '';
    const sep = flag === '--repo' ? value.indexOf('=') : -1;
    const key = flag === '--repo' ? value.slice(0, sep) : '';
    const dir = value.slice(sep + 1);
    if (!dir || dir.startsWith('--') || (flag === '--repo' && (sep < 1 || !alias.test(key))) || repos.has(key)) throw new Error(usage);
    repos.set(key, resolve(dir));
  }
  if (!paths.length) throw new Error(usage);
  const report = await checkFeatureRefs(paths, repos);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'passed') process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 2; });
}
