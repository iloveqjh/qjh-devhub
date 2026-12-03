---
name: devhub-deep-diagnosis
description: 接手续作已在 QJH DevHub 任务卡开启深度排查的任务，核对已有证据、选择能区分原因的验证路径，回报可续接的结论。
---

# 深度排查

1. 从负责人给的当前交接开始。经 MCP 先读 `get_handoff`，再用 `get_diagnosis_context` 取当前排查编号、已知证据、进展和答复。用本机命令时，分别使用 `agent-handoff.mjs read` 和 `diagnosis`。没有活动排查时，按普通交接继续。
2. 选一个影响当前验收的具体疑问。只记实际观察、来源和下一条能区分原因的检查。有可复用证据就先核对它对应的修订、候选或回执。先做成本低且有区分度的检查。
3. 相同条件下重复尝试又得不到新信息时，换一个能排除原因的实验。只有条件实际改变才重跑原检查。授权或范围待确认时暂停相关操作，用现有负责人答复流程提一个具体问题。
4. 用 `report_direction` 或 `agent-handoff.mjs report-direction` 回报。用 `approach` 写本轮采用的检查，用 `reason` 写实际观察与结论，用 `nextAction` 写下一步及何时算验证完成。把未验证的原因留在假设中。随报告填写当前 `diagnosis.roundId`、`diagnosis.outcome`（`investigating`、`blocked` 或 `resolved`），并按需引用排查上下文中的证据 `kind` 与 `id`。
5. 交付用原来的 `submit_delivery` 或本机 `submit`。回传结果不确定时先核对入库，原样重试复用原报告编号。交接、排查编号或候选换版后，先重新核对当前记录。下次换会话从已证实的事实和仍待验证的问题继续。

用简短的决策摘要记录采取某条路径的原因。实际读取、入库与候选检查由服务记录核对，负责人按原流程决定验收。保持功能范围和已发授权，范围外的发现留作建议。

[工作台操作和命令示例](../../../docs/深度排查.md)
