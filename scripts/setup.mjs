import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const setupDir = join(root, '.devhub', 'setup');
const stampPath = join(setupDir, 'install.json');
const lockPath = join(setupDir, 'install.lock');
const nodeVersion = process.versions.node;
const requiredPackages = ['@electric-sql/pglite', '@modelcontextprotocol/sdk', 'fastify', 'postgres', 'vue', 'zod', 'vite', '@vitejs/plugin-vue'];
const defaultPort = 4180;

async function exists(path) {
  try { await access(path, constants.R_OK); return true; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
}

function assertVersion() {
  if (Number(nodeVersion.split('.')[0]) < 24) {
    throw new Error(`检测到 Node.js ${nodeVersion}。请安装 Node.js 24 或更新的受支持 LTS 后，重新打开终端。https://nodejs.org/en/download`);
  }
}

function run(executable, args, description, capture = false) {
  return new Promise((ok, reject) => {
    let output = '';
    const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'ignore'] : 'inherit' });
    if (capture) child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.once('error', (error) => reject(new Error(`${description}无法启动（${error.code ?? error.name}）。`)));
    child.once('close', (code, signal) => {
      if (code === 0) ok(output.trim());
      else reject(new Error(`${description}失败（${signal ?? code}）。`));
    });
  });
}

function npm(args, description, capture = false) {
  if (process.platform === 'win32') {
    // Only fixed npm arguments generated below are passed through cmd.exe.
    return run('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], description, capture);
  }
  return run('npm', args, description, capture);
}

async function collectFiles(folder) {
  const entries = await readdir(join(root, folder), { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))) {
    if (entry.name === 'node_modules') continue;
    const child = join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await collectFiles(child));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

async function fingerprint(fileNames) {
  const hash = createHash('sha256');
  for (const name of fileNames) {
    const contents = await readFile(join(root, name));
    hash.update(name.split(sep).join('/')).update('\0').update(String(contents.length)).update('\0').update(contents);
  }
  return hash.digest('hex');
}

async function readStamp() {
  try { return JSON.parse(await readFile(stampPath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

async function missingPackages() {
  const modules = await Promise.all(requiredPackages.map(async (name) => {
    return await exists(join(root, 'node_modules', ...name.split('/'), 'package.json')) ? null : name;
  }));
  return modules.filter(Boolean);
}

async function bundleExists() {
  const index = join(root, 'dist', 'web', 'index.html');
  if (!await exists(index)) return false;
  const html = await readFile(index, 'utf8');
  const files = Array.from(html.matchAll(/(?:src|href)="\/?(assets\/[a-zA-Z0-9_.-]+)"/g), (match) => match[1]);
  if (!files.some((name) => name.endsWith('.js'))) return false;
  return (await Promise.all(files.map((name) => exists(join(root, 'dist', 'web', name))))).every(Boolean);
}

async function inspect() {
  const dependency = await fingerprint(['package.json', 'package-lock.json']);
  const web = await fingerprint([...(await collectFiles('web')), 'src/delivery-json.mjs']);
  const stamp = await readStamp();
  const missing = await missingPackages();
  const bundle = await bundleExists();
  const platform = `${process.platform}/${process.arch}`;
  const dependenciesCurrent = !!(stamp && stamp.schemaVersion === 1 && stamp.dependency === dependency && stamp.nodeVersion === nodeVersion &&
    stamp.platform === platform && !missing.length && await exists(join(root, 'node_modules', '.package-lock.json')));
  const buildCurrent = dependenciesCurrent && stamp.web === web && bundle;
  return { dependency, web, platform, missing, bundle, dependenciesCurrent, buildCurrent };
}

async function withInstallLock(operation) {
  await mkdir(setupDir, { recursive: true });
  let lock;
  try { lock = await open(lockPath, 'wx'); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`安装或构建正在进行。如果上次异常结束，请按安装指南核对进程再处理此锁。\n${lockPath}`);
  }
  try {
    await lock.writeFile(`${process.pid}\n`);
    await operation();
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

async function saveStamp(status) {
  const temporary = `${stampPath}.${process.pid}.tmp`;
  const stamp = { schemaVersion: 1, nodeVersion, platform: status.platform, dependency: status.dependency, web: status.web };
  try {
    await writeFile(temporary, `${JSON.stringify(stamp, null, 2)}\n`, { flag: 'wx' });
    await rename(temporary, stampPath);
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function prepare(force) {
  assertVersion();
  if (!force && (await inspect()).buildCurrent) {
    console.log('QJH DevHub 的依赖和界面构建可直接使用。');
    return;
  }
  await withInstallLock(async () => {
    const status = await inspect();
    if (force || !status.dependenciesCurrent) {
      try { await npm(['--version'], 'npm 版本检查', true); }
      catch { throw new Error('找不到可用的 npm。请确认 Node.js 带 npm，重新打开终端后运行 npm.cmd --version。'); }
      // Remove the success marker before touching dependencies so interrupted repair is retried.
      await unlink(stampPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      console.log('正在从锁文件安装依赖。第一次安装需要访问 npm 包源。');
      await npm(['ci', '--include=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund'], '依赖安装');
      const missing = await missingPackages();
      if (missing.length) throw new Error(`安装后缺少依赖：${missing.join(', ')}。`);
    }
    console.log('正在构建本机界面。');
    await run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', 'web', '--outDir', '../dist/web', '--emptyOutDir'], '界面构建');
    if (!await bundleExists()) throw new Error('构建结束后未找到完整的界面文件。');
    await saveStamp(status);
    console.log('QJH DevHub 安装完成。');
  });
}

async function doctor() {
  console.log(`工程：${root}`);
  console.log(`Node.js：${nodeVersion} · ${process.platform}/${process.arch}`);
  assertVersion();
  try { console.log(`npm：${await npm(['--version'], 'npm 版本检查', true)}`); }
  catch { console.log('npm：不可用。全新的安装或修复需要 npm。'); }
  const status = await inspect();
  console.log(`依赖：${status.dependenciesCurrent ? '与锁文件和 Node.js 版本一致' : '待安装或修复'}`);
  if (status.missing.length) console.log(`缺少：${status.missing.join(', ')}`);
  console.log(`界面文件：${status.buildCurrent ? '可用' : '尚未构建或需要重新构建'}`);
  console.log(`安装锁：${await exists(lockPath) ? '存在，先确认安装进程' : '无'}`);
  const data = process.env.DEVHUB_DATA;
  console.log(`演示数据：${data ? resolve(data) : join(root, '.devhub', 'demo')}`);
  console.log(`工作台数据：${process.env.DEVHUB_DATABASE_URL ? '已指定独立 PostgreSQL（未显示连接凭据）' : data ? resolve(data) : join(root, '.devhub', 'local')}`);
  const port = Number(process.env.DEVHUB_PORT || defaultPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('DEVHUB_PORT 必须是 1024–65535 的整数。');
  const address = `http://127.0.0.1:${port}`;
  let statusText = '未检测到可访问的 QJH DevHub。';
  try {
    const response = await fetch(`${address}/healthz`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (response.ok && (await response.json()).app === 'devhub') statusText = 'QJH DevHub 已启动。';
    else statusText = '端口返回非 QJH DevHub 健康响应。';
  } catch { /* A stopped server or a busy port does not block installation status. */ }
  console.log(`${address} · ${statusText}`);
}

const action = process.argv[2];
try {
  if (action === 'doctor') await doctor();
  else if (action === 'install' || action === 'prepare') await prepare(action === 'install');
  else throw new Error('用法：node scripts/setup.mjs install | prepare | doctor');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
