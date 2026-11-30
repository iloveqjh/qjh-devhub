export const codexStatus = {
  queued: ['正在排队', 'blue'], running: ['正在运行', 'blue'], interrupted: ['已中断', 'amber'],
  failed: ['执行失败', 'red'], cancelled: ['已停止', 'neutral'], succeeded: ['运行完成', 'green'],
  stale: ['修订已替换', 'neutral'], cancelling: ['正在停止', 'amber'],
}

export const codexPhase = {
  preflight: '正在核对执行条件', launching: '正在启动 Codex', running: 'Codex 正在处理任务',
  verifying: '正在独立复核提交和测试', reconciling: '正在核对已有提交与回传',
}
