import { processIntakeReceipt, recoverInterruptedIntake } from './core.mjs';
import {
  authorizeIntakeDispatch, awaitingIntakeDispatches, claimIntakeDispatch, intakeRecoveryAlreadyUsed, isUnsentIntakeDispatch, nextIntakeDispatch,
  pendingIntakeReceipt, persistedIntakeTargets, recordIntakeDispatch, recordIntakeRecovery,
  recordIntakeRecoveryBlocker, recoverUnsentIntakeDispatch, recoveringIntakeWriters, saveIntakeReceipt, uncertainIntakeWriter,
} from './intake.mjs';

const outcomes = new Set(['sent', 'not_sent', 'rejected', 'unknown', 'busy']);

export function createIntakeRunner({ store, config, adapter, attachmentStore, onError, interval = 500, recovery }) {
  let timer;
  let ongoing;
  let stopped = false;
  let recovering;
  let activatedTargets;
  const checkAgain = new Map();
  const closing = new AbortController();
  const recoveryInterval = Number.isSafeInteger(recovery?.checkIntervalMs) ? Math.max(0, recovery.checkIntervalMs) : 3000;

  function noteRecovery(state, id, status) {
    if (recovering.has(id)) recordIntakeRecovery(state, config, id, status);
  }

  async function contact(dispatch, operation) {
    const lookup = operation === 'lookup';
    let outcome;
    try {
      outcome = await adapter[operation](structuredClone(dispatch), {
        signal: AbortSignal.any([closing.signal, AbortSignal.timeout(20_000)]),
      });
    } catch {
      // The adapter may have sent the message before losing its reply.
      outcome = { status: 'unknown' };
    }
    if (!outcomes.has(outcome?.status)) outcome = { status: 'unknown' };
    if (outcome.status === 'rejected') outcome = { status: 'not_sent' };
    if (lookup && dispatch.externalRef &&
        (outcome.status === 'not_sent' || (outcome.externalRef && outcome.externalRef !== dispatch.externalRef))) {
      // A conflicting lookup cannot erase a previously acknowledged original turn.
      outcome = { status: 'unknown' };
    }
    if (recovery && lookup && dispatch.role === 'executor' && outcome.status === 'unknown') recovering.add(dispatch.id);
    const recoveryStatus = lookup && recovering.has(dispatch.id)
      ? outcome.receipt ? 'receipt_matched'
        : outcome.status === 'sent' && outcome.activity === 'active' ? 'active'
        : outcome.status === 'unknown' ? 'uncertain'
        : outcome.status === 'not_sent' ? 'not_sent'
        : 'waiting'
      : null;
    const recoveryChanged = recoveryStatus && !dispatch.recovery?.some((event) => event.status === recoveryStatus);
    if (lookup && !outcome.receipt && (outcome.status === dispatch.status || outcome.status === 'busy' || dispatch.status === 'received') &&
        (outcome.externalRef === undefined || outcome.externalRef === dispatch.externalRef) && !recoveryChanged) return;
    try {
      await store.mutate((state) => {
        const saved = recordIntakeDispatch(state, config, dispatch.id, outcome, { lookup });
        if (outcome.receipt) saveIntakeReceipt(state, config, dispatch.id, outcome.receipt);
        if (recoveryStatus) noteRecovery(state, dispatch.id, recoveryStatus);
        if (outcome.receipt && saved.exitVerified) noteRecovery(state, dispatch.id, 'exit_confirmed');
      });
    } catch (error) {
      await store.mutate((state) => {
        recordIntakeDispatch(state, config, dispatch.id, { status: 'unknown' }, { lookup });
        if (lookup) noteRecovery(state, dispatch.id, 'uncertain');
      });
      throw error;
    }
  }

  async function synchronizeTargets(state) {
    if (!recovery) return;
    const targets = persistedIntakeTargets(state, config);
    if (!targets) return;
    const key = JSON.stringify([targets.controller, targets.executor, targets.reviewer]);
    if (activatedTargets === key) return;
    await recovery.activated?.({ ...targets });
    config.targets = targets;
    activatedTargets = key;
  }

  async function recoverUncertainWriter(id) {
    const state = await store.read();
    // Completing the original is safer than replacing it whenever its receipt is available.
    if (pendingIntakeReceipt(state, config)) return;
    const dispatch = uncertainIntakeWriter(state, config, id);
    if (!dispatch) return;
    async function blocked(reason) {
      if (dispatch.recoveryBlocker === reason || stopped) return;
      await store.mutate((snapshot) => recordIntakeRecoveryBlocker(snapshot, config, id, reason));
    }
    if (!dispatch.externalRef) {
      await blocked('缺少可核对的原 Codex 回合编号。');
      return;
    }
    if (intakeRecoveryAlreadyUsed(state, dispatch)) {
      await blocked('任务已自动新开过一次尝试，需人工核对本次中断。');
      return;
    }
    if ((checkAgain.get(id) ?? 0) > Date.now()) return;
    checkAgain.set(id, Date.now() + recoveryInterval);
    let result;
    try {
      result = await recovery.check(structuredClone(dispatch), {
        signal: AbortSignal.any([closing.signal, AbortSignal.timeout(60_000)]),
      });
    } catch (error) {
      onError?.(error);
      await blocked('原回合或写手进程核对失败，尚无足够证据。');
      return;
    }
    if (stopped) return;
    if (result?.state !== 'ready') {
      const reason = typeof result?.reason === 'string' && result.reason.trim().length > 0 && result.reason.trim().length <= 240
        ? result.reason.trim()
        : '尚未取得原回合和写手进程的退出证明。';
      await blocked(reason);
      return;
    }
    try {
      await store.mutate((snapshot) => recoverInterruptedIntake(snapshot, config, {
        taskId: dispatch.binding.taskId, dispatchId: id, turnId: dispatch.externalRef,
        proof: result.proof, newTargets: result.newTargets, automatic: true,
      }));
    } catch (error) {
      onError?.(error);
      await blocked('核对完成后任务状态或恢复证据发生变化，需重新核对。');
    }
  }

  async function consume(receipt) {
    const stagedIds = [];
    try {
      await store.mutate(async (state) => {
        noteRecovery(state, receipt.dispatchId, 'receipt_matched');
        const result = await processIntakeReceipt(state, config, receipt.id, {
          saveAttachment: async (input) => {
            const metadata = await attachmentStore.stage(input);
            stagedIds.push(metadata.id);
            return metadata;
          },
        });
        if (receipt.result.exited === true) noteRecovery(state, receipt.dispatchId, 'exit_confirmed');
        return result;
      });
    } catch (error) {
      await Promise.all(stagedIds.map((id) => attachmentStore.discard(id).catch(onError)));
      throw error;
    }
  }

  async function step() {
    const state = await store.read();
    await synchronizeTargets(state);
    if (stopped) return;
    recovering ??= new Set(recoveringIntakeWriters(state, config));
    const receipt = pendingIntakeReceipt(state, config);
    if (receipt) {
      await consume(receipt);
      return;
    }
    // Reuse the original dispatch only when the database proves the transport was never authorized.
    const outstanding = awaitingIntakeDispatches(state, config);
    for (const dispatch of outstanding) {
      if (isUnsentIntakeDispatch(dispatch)) {
        await store.mutate((snapshot) => recoverUnsentIntakeDispatch(snapshot, config, dispatch.id));
      } else {
        await contact(dispatch, 'lookup');
      }
      if (stopped) return;
    }
    if (recovery) {
      for (const dispatch of outstanding) {
        if (dispatch.role === 'executor') await recoverUncertainWriter(dispatch.id);
        if (stopped) return;
      }
    }
    if (outstanding.length || !nextIntakeDispatch(state, config)) return;
    const { result: claimed } = await store.mutate((snapshot) => claimIntakeDispatch(snapshot, config));
    if (!claimed || stopped) return;
    const { result: authorized } = await store.mutate((snapshot) => authorizeIntakeDispatch(snapshot, config, claimed.id));
    if (authorized && !stopped) await contact(authorized, 'send');
  }

  function tick() {
    if (stopped) return Promise.resolve();
    ongoing ??= step().finally(() => { ongoing = undefined; });
    return ongoing;
  }

  return {
    tick,
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => void tick().catch(onError), interval);
      timer.unref();
      void tick().catch(onError);
    },
    async stop() {
      stopped = true;
      closing.abort();
      clearInterval(timer);
      await ongoing?.catch(onError);
    },
  };
}
