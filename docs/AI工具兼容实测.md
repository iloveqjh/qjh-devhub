# AI 工具接入与兼容实测

在 DevHub 准备一次任务交接，可以把它复制给能处理文字的 AI，也可以让支持本机 stdio MCP 的客户端直接读取和回传。两条路径都把结果保存在原任务下，由负责人核对证据、选择候选并决定验收。

## 先跑通手工交接

1. 按安装指南启动合成演示，或在试用工作区创建一项合成任务。比如「两条公告都是 20 日，按日期去重后应只剩一条」。写清修改范围和完成标准，再确认任务。[Windows 安装与演示](Windows安装指南.md)
2. 在任务页点「准备任务说明 → 复制任务说明」。把生成的说明交给你选用的 AI，要求按说明中的 JSON 模板回报。模板内的项目、任务、修订和输入摘要应原样保留。
3. 回到同一任务点「带回 AI 的结果」，粘贴含一份报告 JSON 的回复，或选择报告文件。如果手上直接有生成的文件，点「我有成品文件」。工作台据此保存文件名和内容摘要，供你核对版本。
4. 打开这条记录，确认回报属于当前修订。只有说明时，可点「补交产物报告」。收到可复核的产物后，再按完成标准记录观察或测试证据，最后由负责人决定是否接受。

粘贴之前请检查交接里附带的资料。DevHub 和 MCP 在本机通信，AI 客户端仍按自己的模型和服务配置处理所收到的内容。

## 使用本机 MCP 回传

1. 在同一台机器启动 DevHub。在已经准备交接的任务里展开「交接文件与 MCP 授权」，对当前交接包点「生成 MCP 授权」。授权一小时内有效，只覆盖签发时的交接。
2. 在客户端的本机 stdio 配置里把 `command` 设为 Node.js 可执行文件，将 DevHub 源码中 `src/mcp.mjs` 的绝对路径放入 `args`。向该子进程传入 `DEVHUB_MCP_TOKEN` 和 `DEVHUB_PORT`，端口默认 `4180`。授权值放在临时进程环境中。发给 AI 的是工作台生成的任务指令。
3. 先用 `get_handoff` 读取任务和当前范围。有做法或方向需要记录时用 `report_direction`，完成后用 `submit_delivery` 回传。保持本次交接的 `projectId`、`handoffId`、`taskId`、`revision` 和 `inputDigest`。同内容重试沿用原 `reportId`。
4. 在任务页确认实际出现本次回执。验收结束后可在交接包下点「撤销」。任务换修订时重新准备交接并签发授权。

## Codex CLI

在隔离合成项目的 `.codex/config.toml` 中配置本机 stdio 服务。用 `env_vars` 将 `DEVHUB_MCP_TOKEN` 和 `DEVHUB_PORT` 从启动 Codex 的进程转发给桥接。启动后用 `/mcp` 查看工具，再执行上面的读取和回传步骤。[项目配置及 PowerShell 启动命令](可选集成安装.md#codex-cli-本地-mcp) · [Codex 官方 MCP 指南](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

在 DevHub 工程目录可运行真实回传验收。先安装依赖，确认 `codex login status` 成功，并使用有模型连接的环境。脚本使用独立端口、临时数据库和合成交接。

```powershell
npm.cmd run test:codex:live
```

**已测版本为 Codex CLI `0.171.0-alpha.13.2`。** 通过真实模型会话和 MCP 读取了功能范围与完成标准，回传后数据库重开仍可读取回执，撤销授权后读取返回 `401`。该命令核对 `scopeMatched`、`criterionMatched`、`persistedAfterReopen` 和总体 `pass`。受管代码修改另有专用流程。[回传脚本](../scripts/codex-live-check.mjs) · [受管运行与检查](Codex受管运行.md)

## 腾讯 WorkBuddy

在合成工作空间里打开「新建任务 → ＋ → 模式 → 仅问答」，粘贴 DevHub 生成的任务说明。收到 JSON 后，按手工交接步骤导入原任务。这条路径适合先验证理解和回报格式。[WorkBuddy 官方任务栏指南](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Task-Bar)

**已测桌面版 `5.9.3`。** 实际问答返回了合成日期去重结果，报告在 DevHub 中登记为待复查。同一份报告导入两次沿用同一个回执。WorkBuddy 随附 CLI 通过独立的临时配置完成了 MCP 握手，显示已连接。另用标准 MCP 客户端核对了工具调用、重复回报和任务授权。

桌面界面中未显示试用项目配置里的 DevHub 服务，桌面模型经 MCP 自动回传待验。要继续尝试时，可按官方指南在隔离项目查看连接器和项目级配置入口。以能实际调用 `get_handoff`、且 DevHub 中出现 `submit_delivery` 的回执为验收条件。[WorkBuddy 项目级 MCP 配置](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide) · [WorkBuddy Code CLI MCP 指南](https://www.codebuddy.cn/docs/cli/mcp)

## DeepSeek Harness

在合成工作目录准备 `devhub.local.patch.yml`，把示例路径改成实际路径，并从配置了 `DEVHUB_MCP_TOKEN` 的临时进程启动 CLI。端口应与正在运行的 DevHub 一致。这个配置使用官方插件的 stdio 入口。[Harness 官方 MCP 插件](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md) · [桌面版 CLI 入口](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#terminal-command)

```yaml
- insert:
    - id: mcp-devhub
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: devhub
        transport: stdio
        command: 'C:/dev/runtime/node.exe'
        args: ['C:/dev/QJH-DevHub/src/mcp.mjs']
        cwd: 'C:/dev/synthetic-project'
        env:
          DEVHUB_PORT: '4180'
          DEVHUB_MCP_TOKEN: !!js process.env.DEVHUB_MCP_TOKEN
```

用 `dsh --profile headless --patch .\devhub.local.patch.yml "替换为 DevHub 生成的合成任务指令"` 运行，或将补丁加载到当前合成项目的 CLI 配置。带 `devhub` 命名空间的工具会以 `mcp__devhub__get_handoff` 等名称出现。让客户端先读交接，再回传报告，回到 DevHub 检查当前任务和修订。[Harness CLI 配置与参数](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md)

**已测桌面版附带 CLI `0.2.2-rc.1` 和官方 npm CLI `0.2.2-rc.5`。** 两个版本都通过真实 MCP 读取指定功能，提交方向和交付。重复回报各保留一条。跨项目读取和撤销授权后读取被拒绝。两项合成检查完成后进入待人工决定。另在桌面版附带 CLI 中复查任务改绑，旧授权读取和旧回传也被拒绝。模型响应由本机固定脚本提供，桌面界面和真实 DeepSeek 模型推理待验。

## 从哪一步开始排查

| 看到的情况 | 处理办法 |
| --- | --- |
| 客户端列表没有 DevHub | 看当前项目是否加载了这份配置。核对 Node、桥接脚本的绝对路径和环境变量传递。 |
| 找到工具，但读不到任务 | 检查本机工作台是否正在运行、端口是否一致，再确认令牌和当前交接对应，仍在有效期内。 |
| Codex 显示已登录，但尚未调用 MCP 就超时 | 分开检查模型连通性与本机 MCP。若使用已有的可信 HTTP 代理，只把代理配置应用到本次 CLI 进程，令 DevHub 回环访问保持直连。[Windows 代理排查](可选集成安装.md#windows-代理排查) |
| 回传提示交接变化或报告编号冲突 | 用当前交接重读任务。原样重试保留原编号，改过报告内容时使用新编号。手工导入可点「复制更正说明（新报告编号）」。 |
| 客户端显示已连接，任务页还没有回报 | 检查客户端是否完成 `submit_delivery`，并确认工作台开在同一任务修订。只有文本回复时，可走手工导入。 |

开发验收可运行 `npm.cmd run verify` 检查协议、版本与权限回归，再单独运行所需客户端。以上实测均使用合成任务。
