import { createReadStream } from 'node:fs';
import { z } from 'zod';
import {
  BridgeError, deliveryReport, directionReport, handoffPath, MAX_REPORT_BYTES, objectId, projectAndHandoff,
  readConfig, readDiagnosisContext, reportContext, requestApi, submitDirectionReport,
} from './agent-client.mjs';
import { checkDeliveryFields } from './delivery-json.mjs';

const usage = [
  '用法',
  '  node src/agent-handoff.mjs check',
  '  node src/agent-handoff.mjs check <projectId> <handoffId>',
  '  node src/agent-handoff.mjs read <projectId> <handoffId>',
  '  node src/agent-handoff.mjs diagnosis <projectId> <handoffId>',
  '  node src/agent-handoff.mjs report-direction <report.json|->',
  '  node src/agent-handoff.mjs submit <report.json|->',
  '',
  '用 DEVHUB_MCP_TOKEN 提供当前交接授权。DEVHUB_PORT 默认 4180。输入 - 从标准输入读取 UTF-8 JSON。',
  '先用 read 读取交接，再用 diagnosis 查看当前轮次、证据编号和负责人答复。',
  '检查证据的 relevance 为 current 时该条结果适用于当前验收，historical 表示历史检查，supplemental 表示补充观察。',
  '方向汇报包含 projectId、handoffId、taskId、revision、inputDigest、reportId、approach、reason 和 nextAction。',
  '从 read 取得交接的 id（作为 handoffId）、项目、任务、修订和摘要。原样重试沿用 reportId。',
  '可用 assumptions 记录待确认事项，用 decision.question 和可选 decision.options 提请负责人决定。',
  '排查汇报另填 diagnosis.roundId、outcome（investigating / blocked / resolved）和 evidence（至多 12 个 {kind,id}）。',
  '用 diagnosis 返回的 round.id 和 evidence 中的 kind、id。resolved 表示 AI 汇报已解决，仍由负责人核对。',
].join('\n');

const responseSchemas = {
  check: z.array(z.object({ id: objectId, name: z.string().min(1) })).length(1),
  checkHandoff: projectAndHandoff.extend({ status: z.literal('current'), revision: reportContext.shape.revision }),
  read: reportContext.omit({ handoffId: true }).extend({
    id: objectId,
    title: z.string().min(1),
    criteria: z.array(z.string()),
  }).loose(),
  submit: z.object({ deliveryId: objectId, status: z.literal('review_pending'), duplicate: z.boolean() }),
};

async function readReport(path, schema, kind) {
  const chunks = [];
  let length = 0;
  const input = path === '-' ? process.stdin : createReadStream(path);
  try {
    for await (const chunk of input) {
      length += chunk.length;
      if (length > MAX_REPORT_BYTES) throw new BridgeError('报告超出大小上限（128 KiB）。');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(path === '-' ? '无法读取标准输入中的报告。' : '无法读取指定的报告文件，请核对文件路径和权限。');
  }

  let source;
  let json;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    json = JSON.parse(source);
  } catch {
    throw new BridgeError('请输入一个 UTF-8 编码的报告 JSON 对象。');
  }

  try {
    checkDeliveryFields(source);
  } catch {
    throw new BridgeError('报告 JSON 存在重复字段，请每个字段只保留一项。');
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const [field] = parsed.error.issues[0].path;
    throw new BridgeError(field
      ? `报告字段 ${field} 不符合${kind}格式，请核对当前交接和报告模板。`
      : `报告必须是符合${kind}模板的 JSON 对象。请检查版本和额外字段。`);
  }
  return parsed.data;
}

async function main([command, ...args]) {
  if (command === '--help' && args.length === 0) {
    process.stdout.write(usage + '\n');
    return;
  }

  const arity = { check: [0, 2], read: [2], diagnosis: [2], 'report-direction': [1], submit: [1] };
  if (!Object.hasOwn(arity, command) || !arity[command].includes(args.length)) throw new BridgeError(usage);

  const config = readConfig(process.env);
  const checkingHandoff = command === 'check' && args.length === 2;
  let expectedScope;
  let result;
  if (command === 'check' && !checkingHandoff) {
    result = await requestApi(config, { path: '/api/agent/projects' });
  } else if (command === 'read' || command === 'diagnosis' || checkingHandoff) {
    const [projectId, handoffId] = args;
    const parsed = projectAndHandoff.safeParse({ projectId, handoffId });
    if (!parsed.success) throw new BridgeError('项目或交接编号无效，请使用工作台提供的 projectId 和 handoffId。');
    expectedScope = parsed.data;
    const path = handoffPath(expectedScope);
    result = command === 'diagnosis' ? await readDiagnosisContext(config, expectedScope)
      : await requestApi(config, { path: checkingHandoff ? `${path}/check` : path });
  } else if (command === 'report-direction') {
    result = await submitDirectionReport(config, await readReport(args[0], directionReport, '方向汇报'));
  } else {
    const report = await readReport(args[0], deliveryReport, '交付');
    result = await requestApi(config, { path: `${handoffPath(report)}/deliveries`, report });
  }

  const responseSchema = responseSchemas[checkingHandoff ? 'checkHandoff' : command];
  const resultHandoffId = checkingHandoff ? result.handoffId : result.id;
  if (responseSchema && (!responseSchema.safeParse(result).success ||
    (expectedScope && (result.projectId !== expectedScope.projectId || resultHandoffId !== expectedScope.handoffId)))) {
    throw new BridgeError('本地 API 返回的内容与请求不符，请核对 DevHub 服务和端口。');
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write((error instanceof BridgeError ? error.message : '本地交接命令执行失败。') + '\n');
  process.exitCode = 1;
}
