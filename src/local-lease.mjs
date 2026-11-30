import { execFile } from 'node:child_process';
import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Windows can prove an empty legacy marker is abandoned: DeleteOnClose is
// acquired with exclusive access, so this cannot remove an open owner's file.
const discardClosedMarker = `
$ErrorActionPreference = 'Stop'
try {
  $marker = [IO.FileStream]::new($env:DEVHUB_MARKER_PATH, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
  $marker.Dispose()
} catch [IO.FileNotFoundException] { exit 0 }
catch { exit 1 }`;

async function removeStaleMarker(path, guard) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`锁文件类型异常，已保留现场。请核对数据目录：${path}`);
    const savedPid = (await readFile(path, 'utf8')).trim();
    if (savedPid && !/^[1-9]\d{0,9}$/.test(savedPid)) throw new Error(`锁文件的进程号无法识别。请保留该目录并从备份恢复到新实例：${path}`);
    if (savedPid) {
      let stopped = false;
      try { process.kill(Number(savedPid), 0); }
      catch (error) { if (error.code === 'ESRCH') stopped = true; }
      if (!stopped) throw new Error(`上次本地数据库的进程仍存在或无法核对（PID ${savedPid}）。请先关闭使用此目录的实例：${path}`);
    }
    if (process.platform === 'win32') {
      const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      try {
        await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', discardClosedMarker], {
          env: { ...process.env, DEVHUB_MARKER_PATH: path }, windowsHide: true, timeout: 8000,
        });
      } catch {
        throw new Error(`锁仍被打开或系统无法核对。请先关闭正在使用该目录的程序再重试：${path}`);
      }
    } else {
      if (guard || !savedPid) throw new Error(`无法确认该获取锁已关闭。请保留原目录并在新实例中恢复备份：${path}`);
      await unlink(path);
    }
  } catch (error) {
    if (['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) {
      throw new Error(`锁文件正在使用或权限不足，请核对占用进程后重试：${path}`);
    }
    if (error.code !== 'ENOENT') throw error;
  }
}

async function claim(path, allowRecovery, guard = false) {
  try { return await open(path, 'wx'); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!allowRecovery) throw new Error(`数据目录已有实例或上次异常关闭留下的锁：${path}`);
  }
  await removeStaleMarker(path, guard);
  try { return await open(path, 'wx'); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`另一个实例正在使用这个锁，请稍后再启动：${path}`);
  }
}

async function release(file, path) {
  // Keep the handle open until the name is removed. An orphan recovery cannot
  // release this pathname between our close and unlink and then acquire it.
  try { await unlink(path); }
  finally { await file.close(); }
}

export async function openLocalLease(path, allowRecovery) {
  const guardPath = `${path}.acquiring`;
  const guard = await claim(guardPath, allowRecovery, true);
  try {
    await guard.writeFile(String(process.pid));
    const lease = await claim(path, allowRecovery);
    try { await lease.writeFile(String(process.pid)); }
    catch (error) {
      await release(lease, path);
      throw error;
    }
    let closing;
    return () => closing ??= release(lease, path);
  } finally {
    await release(guard, guardPath);
  }
}
