import { verifyIntakeAutoRecovery, IntakeAutoRecoveryBlocked } from './intake-auto-proof.mjs';
import { validCodexJobName } from './codex-process-group.mjs';

const blocked = (reason) => ({ state: 'blocked', reason });

function pidStillExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export function createIntakeAutoRecovery({
  directory, writerDirectory, editableFiles, history, loadProcessEvidence, prepareReplacement,
}) {
  return {
    checkIntervalMs: 2000,
    async check(dispatch, { signal }) {
      if (!dispatch.externalRef) return blocked('缺少原 Codex 回合编号，无法核对。');
      const id = { dispatchId: dispatch.id, turnId: dispatch.externalRef, signal };
      let observation;
      try {
        observation = await history.observe('executor', id);
      } catch {
        return blocked('无法读取原 Codex 回合。');
      }
      if (!observation || observation.threadId !== dispatch.target || observation.turnId !== dispatch.externalRef ||
          observation.dispatchId !== dispatch.id) return blocked('无法核对原 Codex 回合和派工是否一致。');
      if (observation.status === 'inProgress') {
        return blocked(observation.source === 'turn/start' ? '原 Codex 回合仍在运行。' : '历史记录仍显示运行中，无法确认原回合退出。');
      }
      if (observation.status !== 'interrupted') return blocked('原回合没有可用于恢复的中断记录。');

      let processEvidence;
      try {
        processEvidence = await loadProcessEvidence(dispatch);
        if (!processEvidence || processEvidence.dispatchId !== dispatch.id || processEvidence.threadId !== dispatch.target ||
            processEvidence.turnId !== dispatch.externalRef) return blocked('缺少与原回合绑定的写手进程记录。');
        if (!validCodexJobName(processEvidence.jobName)) {
          if (!Number.isSafeInteger(processEvidence.pid) || processEvidence.pid <= 0) return blocked('缺少与原回合绑定的写手进程记录。');
          if (pidStillExists(processEvidence.pid)) return blocked('原写手进程尚未退出，或其进程编号已被占用。');
          if (processEvidence.treeStopped !== true) return blocked('原回合已中断，但缺少原写手及子进程的退出证明。');
        }
      } catch {
        return blocked('无法核对原写手进程是否退出。');
      }

      let proof;
      try {
        proof = await verifyIntakeAutoRecovery({ directory, writerDirectory, dispatch, observation, processEvidence, editableFiles, signal });
      } catch (error) {
        return blocked(error instanceof IntakeAutoRecoveryBlocked ? error.message : '无法验证进程退出或封存半成品。');
      }

      try {
        const newTargets = await prepareReplacement(dispatch, { signal });
        return { state: 'ready', proof, newTargets };
      } catch {
        return blocked('半成品已封存，但暂时无法登记新的执行和复查会话。');
      }
    },
  };
}
