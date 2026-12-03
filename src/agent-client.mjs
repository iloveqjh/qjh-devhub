import { request } from 'node:http';
import { z } from 'zod';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4180;
export const MAX_REPORT_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export const objectId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
// MCP formats validation errors for the caller. Keep unknown field names out of
// these errors because the input may contain a mistakenly pasted credential.
function unknownFields(issue) {
  if (issue.code === 'unrecognized_keys') return '请求包含未知字段。';
}

export const projectAndHandoff = z.strictObject({ projectId: objectId, handoffId: objectId }, { error: unknownFields });
export const reportContext = projectAndHandoff.extend({
  taskId: objectId,
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const deliveryReport = reportContext.extend({
  schemaVersion: z.literal(1).optional(),
  reportId: objectId,
  summary: z.string().min(1).max(4_000),
  artifact: z.union([z.object({
    path: z.literal('settings.json'),
    content: z.object({ showHints: z.boolean(), theme: z.enum(['light', 'dark']) }).strict(),
  }).strict(), z.object({ kind: z.literal('git_commit'), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i) }).strict(),
  z.object({ kind: z.literal('build_digest'), label: z.string().min(1).max(160), sha256: z.string().regex(/^[a-f0-9]{64}$/i) }).strict()]).optional(),
}).strict();

const diagnosisEvidence = z.strictObject({
  kind: z.enum(['read', 'delivery', 'check']),
  id: objectId,
}, { error: unknownFields });

const evidenceReferences = z.array(diagnosisEvidence).max(12).refine(
  items => new Set(items.map(({ kind, id }) => `${kind}:${id}`)).size === items.length,
  '同一证据编号只能引用一次。',
);

const diagnosisReport = z.strictObject({
  roundId: objectId,
  outcome: z.enum(['investigating', 'blocked', 'resolved']),
  evidence: evidenceReferences,
}, { error: unknownFields });

const directionAssumptions = z.array(z.string().trim().min(1).max(240)).max(6);
const decisionOptions = z.array(z.string().trim().min(1).max(160)).max(6);
const directionDecision = z.strictObject({
  question: z.string().trim().min(1).max(500),
  options: decisionOptions.optional(),
}, { error: unknownFields });

export const directionReport = reportContext.extend({
  reportId: objectId.max(100),
  approach: z.string().trim().min(1).max(1200),
  reason: z.string().trim().min(1).max(1200),
  nextAction: z.string().trim().min(1).max(800),
  assumptions: directionAssumptions.optional(),
  decision: directionDecision.optional(),
  diagnosis: diagnosisReport.extend({ evidence: evidenceReferences.default([]) }).optional(),
});

const scopedEvidence = diagnosisEvidence.extend({
  createdAt: z.iso.datetime(), status: z.string().min(1), source: z.string().min(1),
});
const diagnosisEvidenceReceipt = z.discriminatedUnion('kind', [
  scopedEvidence.extend({ kind: z.enum(['read', 'delivery']) }),
  scopedEvidence.extend({
    kind: z.literal('check'),
    candidateId: objectId.optional(),
    runId: objectId.optional(),
    relevance: z.enum(['current', 'historical', 'supplemental']).optional(),
  }),
]);

const diagnosisContext = z.discriminatedUnion('active', [
  z.strictObject({ active: z.literal(false), reports: z.tuple([]), evidence: z.tuple([]), decisions: z.tuple([]) }),
  z.strictObject({
    active: z.literal(true),
    round: reportContext.extend({ id: objectId, openedAt: z.iso.datetime(), closedAt: z.null() }),
    reports: z.array(directionReport.pick({
      reportId: true, approach: true, reason: true, nextAction: true,
    }).extend({
      id: objectId,
      assumptions: directionAssumptions,
      createdAt: z.iso.datetime(),
      diagnosis: diagnosisReport,
    })),
    evidence: z.array(diagnosisEvidenceReceipt),
    decisions: z.array(directionDecision.extend({
      id: objectId,
      revision: reportContext.shape.revision,
      options: decisionOptions,
      createdAt: z.iso.datetime(),
      status: z.enum(['waiting', 'answered', 'closed']),
      answer: z.strictObject({ text: z.string().min(1), at: z.iso.datetime() }).nullable(),
    })),
  }),
]);

const directionReceipt = z.strictObject({ directionId: objectId, duplicate: z.boolean() });

export class BridgeError extends Error {}

export function readConfig(env) {
  const token = env.DEVHUB_MCP_TOKEN;
  if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(token)) {
    throw new BridgeError('需要在本地进程中设置有效的 DEVHUB_MCP_TOKEN。');
  }

  const rawPort = env.DEVHUB_PORT ?? String(DEFAULT_PORT);
  const port = Number(rawPort);
  if (!/^[1-9][0-9]{0,4}$/.test(rawPort) || port > 65_535) {
    throw new BridgeError('DEVHUB_PORT 必须是 1 到 65535 的整数。');
  }

  return { token, port };
}

function apiProblem(status, code) {
  if (status >= 300 && status < 400) return '本地 API 返回重定向，调用已拒绝。';
  if (status === 403 && code === 'agent_handoff_read_only') return '当前 DevHub 处于查看模式，无法读取交接。';
  if (status === 401 || status === 403) return '本地授权无效，请核对令牌和期限。';
  if (status === 404) return '该项目或交接在当前授权范围内不可用。';
  if (status === 409) return {
    handoff_replaced: '交接已被替换。请让负责人在任务页提供当前交接和新的授权。',
    report_snapshot_mismatch: '报告的修订号或输入摘要不匹配。请重新读取当前交接，再按原样填写。',
    report_id_conflict: '报告 ID 已登记其他内容。原样重试请沿用 ID。新内容请使用新的报告 ID。',
    owner_decision_pending: '当前交接还在等负责人答复。请在任务页查看，或使用 get_owner_decisions。排查期间也可用本机命令 diagnosis 查看。',
    diagnosis_round_stale: '深度排查轮次已变化。请重新读取当前交接和排查状态。',
    diagnosis_evidence_mismatch: '证据不属于本轮排查。请刷新排查状态并引用返回的证据编号。',
  }[code] || '交接状态已变化。请核对任务当前修订及授权后再继续。';
  if (status === 413) return '报告超出大小上限。';
  if (status === 400 || status === 422) return '报告未通过本地协议校验。';
  if (status === 429) return '本地 API 暂时限制调用频率。';
  return `本地 API 调用失败（HTTP ${status}）。`;
}

export async function requestApi(config, { path, report, signal, maxResponseBytes = MAX_RESPONSE_BYTES }) {
  if (path.includes(config.token)) throw new BridgeError('请求地址包含当前授权令牌，请核对项目和交接编号。');
  const data = report ? Buffer.from(JSON.stringify(report), 'utf8') : null;
  if (data && data.length > MAX_REPORT_BYTES) {
    throw new BridgeError('报告超出大小上限。');
  }
  if (data?.includes(config.token)) throw new BridgeError('报告中包含当前授权令牌，请删除该值后再提交。');

  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise((resolve, reject) => {
    const httpRequest = request({
      hostname: HOST,
      port: config.port,
      path,
      method: data ? 'POST' : 'GET',
      agent: false,
      signal: deadline,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${config.token}`,
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
      },
    }, async response => {
      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > maxResponseBytes) throw new BridgeError('本地 API 响应过大。');
          chunks.push(chunk);
        }

        const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        if (response.statusCode !== 200 && response.statusCode !== 201) {
          let code;
          try { code = JSON.parse(body)?.code; } catch { /* 降级为 HTTP 状态提示。 */ }
          throw new BridgeError(apiProblem(response.statusCode, code));
        }
        const json = JSON.parse(body);
        if (json === null || typeof json !== 'object') throw new BridgeError('本地 API 的响应格式无效。');
        if (JSON.stringify(json).includes(config.token)) throw new BridgeError('本地 API 返回了授权令牌，已阻止显示。');
        resolve(json);
      } catch (error) {
        response.destroy();
        reject(error instanceof BridgeError ? error : new BridgeError('无法读取本地 API 的 JSON 响应。'));
      }
    });

    httpRequest.on('error', error => {
      if (deadline.aborted) return reject(new BridgeError(data
        ? '回传已取消或超时。请在任务页核对这份报告是否已入库，必要时用原报告重试。'
        : '读取请求已取消或超时。请核对工作台端口与客户端能否访问 127.0.0.1。'));
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        return reject(new BridgeError('当前进程无权连接本机 DevHub。可使用 MCP 或手工交接。'));
      }
      reject(new BridgeError('无法连接本地 QJH DevHub API，请核对服务端口和客户端能否访问 127.0.0.1。'));
    });
    httpRequest.end(data);
  });
}

export function handoffPath({ projectId, handoffId }) {
  return `/api/agent/projects/${projectId}/handoffs/${handoffId}`;
}

export async function readDiagnosisContext(config, { projectId, handoffId }, signal) {
  const result = await requestApi(config, { path: `${handoffPath({ projectId, handoffId })}/diagnosis`, signal });
  const parsed = diagnosisContext.safeParse(result);
  if (!parsed.success || (parsed.data.active &&
      (parsed.data.round.projectId !== projectId || parsed.data.round.handoffId !== handoffId))) {
    throw new BridgeError('本地 API 返回的排查状态与请求不符，请核对 DevHub 服务和端口。');
  }
  return parsed.data;
}

export async function submitDirectionReport(config, report, signal) {
  const result = await requestApi(config, { path: `${handoffPath(report)}/direction`, report, signal });
  const parsed = directionReceipt.safeParse(result);
  if (!parsed.success) throw new BridgeError('本地 API 返回了无效的方向汇报回执，请核对 DevHub 服务和端口。');
  return parsed.data;
}
