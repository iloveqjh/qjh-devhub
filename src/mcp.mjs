import { request } from 'node:http';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4180;
const MAX_REPORT_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

const objectId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const projectAndHandoff = z.object({ projectId: objectId, handoffId: objectId }).strict();
const reportContext = projectAndHandoff.extend({
  taskId: objectId,
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const deliveryReport = reportContext.extend({
  schemaVersion: z.literal(1).optional(),
  reportId: objectId,
  summary: z.string().min(1).max(4_000),
  artifact: z.union([z.object({
    path: z.literal('settings.json'),
    content: z.object({ showHints: z.boolean(), theme: z.enum(['light', 'dark']) }).strict(),
  }).strict(), z.object({ kind: z.literal('git_commit'), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i) }).strict(),
  z.object({ kind: z.literal('build_digest'), label: z.string().min(1).max(160), sha256: z.string().regex(/^[a-f0-9]{64}$/i) }).strict()]).optional(),
}).strict();
const directionReport = reportContext.extend({
  reportId: objectId.max(100),
  approach: z.string().trim().min(1).max(1200),
  reason: z.string().trim().min(1).max(1200),
  nextAction: z.string().trim().min(1).max(800),
  assumptions: z.array(z.string().trim().min(1).max(240)).max(6).optional(),
}).strict();

class BridgeError extends Error {}

function readConfig(env) {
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

function apiProblem(status) {
  if (status >= 300 && status < 400) return '本地 API 返回重定向，调用已拒绝。';
  if (status === 401 || status === 403) return '本地授权无效，请核对令牌和期限。';
  if (status === 404) return '该项目或交接在当前授权范围内不可用。';
  if (status === 409) return '交接状态已变化，或者报告 ID 与已提交内容冲突。';
  if (status === 413) return '报告超出大小上限。';
  if (status === 400 || status === 422) return '报告未通过本地协议校验。';
  if (status === 429) return '本地 API 暂时限制调用频率。';
  return `本地 API 调用失败（HTTP ${status}）。`;
}

function requestApi(config, { path, report, signal }) {
  const data = report ? Buffer.from(JSON.stringify(report), 'utf8') : null;
  if (data && data.length > MAX_REPORT_BYTES) {
    throw new BridgeError('报告超出大小上限。');
  }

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
      if (response.statusCode !== 200 && response.statusCode !== 201) {
        response.destroy();
        reject(new BridgeError(apiProblem(response.statusCode)));
        return;
      }

      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > MAX_RESPONSE_BYTES) throw new BridgeError('本地 API 响应过大。');
          chunks.push(chunk);
        }

        const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        const json = JSON.parse(body);
        if (json === null || typeof json !== 'object') throw new BridgeError('本地 API 的响应格式无效。');
        resolve(json);
      } catch (error) {
        response.destroy();
        reject(error instanceof BridgeError ? error : new BridgeError('无法读取本地 API 的 JSON 响应。'));
      }
    });

    httpRequest.on('error', () => reject(new BridgeError(deadline.aborted
      ? '本地 API 请求已取消或超时，可使用原报告 ID 查询或重试。'
      : '无法连接本地 QJH DevHub API，请检查服务是否启动。')));
    httpRequest.end(data);
  });
}

function handoffPath({ projectId, handoffId }) {
  return `/api/agent/projects/${projectId}/handoffs/${handoffId}`;
}

export function createMcpServer(env = process.env) {
  const config = readConfig(env);
  const server = new McpServer({ name: 'devhub-local', version: '0.1.0' }, {
    instructions: '读取授权交接和当前纠偏，汇报做法变更并提交待人工复查的交付。请按交接原样保留修订与摘要。',
  });

  function invoke(args) {
    return requestApi(config, args).then(json => ({
      content: [{ type: 'text', text: JSON.stringify(json) }],
      structuredContent: Array.isArray(json) ? { items: json } : json,
    })).catch(error => ({
      isError: true,
      content: [{ type: 'text', text: error instanceof BridgeError ? error.message : '本地 MCP 请求失败。' }],
    }));
  }

  server.registerTool('list_projects', {
    title: '列出已授权的项目',
    description: '返回当前短时授权能看到的项目。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (_args, { signal }) => invoke({ path: '/api/agent/projects', signal }));

  server.registerTool('get_handoff', {
    title: '读取任务交接',
    description: '读取已授权的交接快照，含任务修订、输入摘要、允许的范围和验收条件。',
    inputSchema: projectAndHandoff,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (args, { signal }) => invoke({ path: handoffPath(args), signal }));

  server.registerTool('report_direction', {
    title: '汇报当前方向',
    description: '提交可供回顾的当前做法、简明判断依据、下一步和待确认事项。只写工作摘要。沿用交接修订与摘要，重试复用 reportId。该汇报不视为验收证据。',
    inputSchema: directionReport,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (report, { signal }) => invoke({ path: `${handoffPath(report)}/direction`, report, signal }));

  server.registerTool('submit_delivery', {
    title: '提交待复查交付',
    description: '提交同一交接快照的待复查报告。保留交接中的项目、任务、修订与输入摘要。重试复用 reportId。',
    inputSchema: deliveryReport,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (report, { signal }) => invoke({ path: `${handoffPath(report)}/deliveries`, report, signal }));

  return server;
}

export async function startMcp(env = process.env) {
  const server = createMcpServer(env);
  await server.connect(new StdioServerTransport());
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await startMcp();
  } catch (error) {
    process.stderr.write(`${error instanceof BridgeError ? error.message : '本地 MCP 服务启动失败。'}\n`);
    process.exitCode = 1;
  }
}
