import { spawnCodexGroup, isCodexGroupStopped } from './codex-process-group.mjs';

export class CodexRunError extends Error {
  constructor(message, uncertain = false) {
    super(message);
    this.name = 'CodexRunError';
    this.uncertain = uncertain;
  }
}

// Only the long-running model turn uses a Windows job. Git and fixed checks
// retain separate deadlines and must return real, successful exit codes.
export function launchManagedCodex({
  executable, args, cwd, env, jobName, signal, onSpawn, findPersistedReceipt,
  timeoutMs = 180_000, deliveryGraceMs = 12_000, receiptPollMs = 500,
}, { spawnGroup = spawnCodexGroup, groupStopped = isCodexGroupStopped } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CodexRunError('本机 Codex 运行已取消。'));
    const child = spawnGroup({ executable, args, cwd, env, jobName });
    let stdout = '';
    let stderr = '';
    let stopReason;
    let receiptId;
    let timer;
    let pollTimer;
    let stopTimer;
    let finished = false;
    let closed = false;
    let rootExited = false;
    let overflow = false;

    function stop(reason) {
      if (finished || rootExited || stopReason) return;
      stopReason = reason;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      stopTimer = setTimeout(() => finish(null), 4_000);
      try {
        if (!child.kill() && reason === 'delivered') stopReason = 'stopFailed';
      } catch { if (reason === 'delivered') stopReason = 'stopFailed'; }
    }
    function cancel() { stop('cancelled'); }

    async function poll() {
      try {
        const receipt = await findPersistedReceipt();
        if (finished || rootExited || stopReason) return;
        if (receipt?.id) {
          receiptId = receipt.id;
          clearTimeout(timer);
          timer = setTimeout(() => stop('delivered'), deliveryGraceMs);
        } else {
          pollTimer = setTimeout(poll, receiptPollMs);
        }
      } catch { stop('store'); }
    }

    async function finish(code) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      clearTimeout(stopTimer);
      signal?.removeEventListener('abort', cancel);
      child.stdout.destroy();
      child.stderr.destroy();
      const treeStopped = await groupStopped(jobName).catch(() => false);
      if (!closed || !treeStopped) {
        child.unref();
        return reject(new CodexRunError('无法确认本轮 Codex 及子进程均已停止。请先核对进程，再恢复运行。', true));
      }
      if (signal?.aborted || stopReason === 'cancelled') return reject(new CodexRunError('本机 Codex 运行已取消。'));
      if (overflow) return reject(new CodexRunError('本机程序输出超出上限。'));
      if (stopReason === 'delivered') {
        return resolve({ code: null, stdout, stderr, naturalExit: false, processGroupStopped: true, supervisedDeliveryId: receiptId });
      }
      const errors = {
        timeout: '本机 Codex 在限定时间内未能完成交付并退出。',
        store: '无法核对本轮已保存的回传。请先检查本机运行记录。',
        spawn: '无法启动已配置的本机 Codex 进程组。',
        register: '无法登记本轮进程，已停止执行。',
        stopFailed: '已回传，本轮受控停止请求未能送达。请核对运行记录。',
      };
      if (stopReason || !Number.isInteger(code)) return reject(new CodexRunError(errors[stopReason] ?? '本机 Codex 进程异常退出。'));
      resolve({ code, stdout, stderr, naturalExit: true, processGroupStopped: true });
    }

    timer = setTimeout(() => stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('spawn', async () => {
      try {
        await onSpawn?.(child.pid);
        if (finished || stopReason) return;
        child.startCodex();
        pollTimer = setTimeout(poll, receiptPollMs);
      } catch { stop('register'); }
    });
    child.once('error', () => stop('spawn'));
    child.once('exit', () => {
      rootExited = true;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      stopTimer ??= setTimeout(() => finish(null), 4_000);
    });
    child.once('close', (code) => { closed = true; void finish(code); });
    for (const [stream, append] of [[child.stdout, value => { stdout += value; }], [child.stderr, value => { stderr += value; }]]) {
      stream.setEncoding('utf8').on('data', value => {
        if (overflow) return;
        append(value);
        if (stdout.length + stderr.length > 512 * 1024) { overflow = true; stop('overflow'); }
      });
    }
  });
}
