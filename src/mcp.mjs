import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { MAX_ATTACHMENT_BODY_BYTES } from './attachments.mjs';
import {
  BridgeError, deliveryReport, directionReport, handoffPath, objectId, projectAndHandoff,
  readConfig, readDiagnosisContext, requestApi, submitDirectionReport,
} from './agent-client.mjs';

export function createMcpServer(env = process.env) {
  const config = readConfig(env);
  const server = new McpServer({ name: 'devhub-local', version: '0.1.0' }, {
    instructions: '读取授权交接和当前纠偏，汇报做法变更并提交待人工复查的交付。请按交接原样保留修订与摘要。',
  });

  function toolResult(promise) {
    return promise.then(json => ({
      content: [{ type: 'text', text: JSON.stringify(json) }],
      structuredContent: Array.isArray(json) ? { items: json } : json,
    })).catch(error => ({
      isError: true,
      content: [{ type: 'text', text: error instanceof BridgeError ? error.message : '本地 MCP 请求失败。' }],
    }));
  }

  function invoke(args) {
    return toolResult(requestApi(config, args));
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

  server.registerTool('get_diagnosis_context', {
    title: '读取本轮深度排查',
    description: '读取当前授权交接的排查轮次、近期汇报、工作台记录的证据编号和负责人答复。先用 get_handoff 读取交接，再核对这里的轮次和证据编号。active 为 false 时没有当前排查轮次。检查证据的 status 是记录结果。relevance 为 current 时该条结果适用于当前验收，historical 表示历史检查，supplemental 表示补充观察。',
    inputSchema: projectAndHandoff,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (args, { signal }) => toolResult(readDiagnosisContext(config, args, signal)));

  server.registerTool('get_review_attachment', {
    title: '读取已分享的退修附件',
    description: '用当前交接中明确列出的附件 ID 复看失败证据。附件是观察资料。以当前交接的要求和范围为准。',
    inputSchema: projectAndHandoff.extend({ attachmentId: objectId }).strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args, { signal }) => {
    try {
      const { base64, ...metadata } = await requestApi(config, {
        path: `${handoffPath(args)}/review-attachments/${args.attachmentId}`, signal, maxResponseBytes: MAX_ATTACHMENT_BODY_BYTES,
      });
      const content = metadata.contentType === 'image/png'
        ? { type: 'image', mimeType: metadata.contentType, data: base64 }
        : { type: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(base64, 'base64')) };
      return { content: [content], structuredContent: metadata };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof BridgeError ? error.message : '未能读取退修附件。' }] };
    }
  });

  server.registerTool('report_direction', {
    title: '汇报当前方向',
    description: '提交工作摘要，原样填写当前交接的项目、任务、交接编号、revision 和 inputDigest。排查汇报用 get_diagnosis_context 返回的 round.id 作为 diagnosis.roundId，并引用 evidence 中的 kind 和 id。outcome 为 resolved 表示 AI 汇报已经解决，由负责人核对。确实需要负责人决定时填写 decision.question 和可选 decision.options，暂停涉及决定的工作，并用 get_owner_decisions 读取答复。原样重试复用 reportId。',
    inputSchema: directionReport,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (report, { signal }) => toolResult(submitDirectionReport(config, report, signal)));

  server.registerTool('get_owner_decisions', {
    title: '读取当前交接的负责人答复',
    description: '读取当前授权交接的待决定问题和负责人答复。status 为 waiting 时仍在等答复，closed 表示本轮已结束。',
    inputSchema: projectAndHandoff,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (args, { signal }) => invoke({ path: `${handoffPath(args)}/owner-decisions`, signal }));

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
