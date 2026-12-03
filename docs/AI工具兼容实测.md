# AI 工具接入与兼容实测

在 DevHub 准备一次任务交接，可以复制给能处理文字的 AI，或由 AI 通过本机命令、stdio MCP 读取和回传。结果保存在原任务下，由负责人核对证据、选择候选并决定验收。

## 先跑通手工交接

1. 按安装指南启动合成演示，或在试用工作区创建一项合成任务。比如「两条公告都是 20 日，按日期去重后应只剩一条」。写清修改范围和完成标准。[Windows 安装与演示](Windows安装指南.md)
2. 在任务页点「确认要求并准备说明」，再复制任务说明。把生成的说明交给你选用的 AI，要求按说明中的 JSON 模板回报。模板内的项目、任务、修订和输入摘要应原样保留。
3. 回到同一任务点「带回 AI 的结果」，粘贴含一份报告 JSON 的回复，或选择报告文件。如果手上直接有生成的文件，点「我有成品文件」。工作台据此保存文件名和内容摘要，供你核对版本。
4. 打开这条记录，确认回报属于当前修订。只有说明时，可点「补交产物报告」。收到可复核的产物后，再按完成标准记录观察或测试证据，最后由负责人决定是否接受。

粘贴之前请检查交接里附带的资料。DevHub 和 MCP 在本机通信，AI 客户端仍按自己的模型和服务配置处理所收到的内容。

## 使用本机命令回传

1. 在同一台电脑打开任务，准备任务说明。展开「交给 AI 与导入结果 → 连接本机 AI」，点「用本机命令交接」。
2. 在专用 PowerShell 窗口设置当前实例端口和授权码，再从这个窗口启动 AI 客户端。将工作台复制的任务指令交给 AI。授权码单独输入，保持在本机进程环境。

   ```powershell
   $env:DEVHUB_PORT = '4180'
   $grantInput = Read-Host '粘贴 DevHub 短期授权码' -AsSecureString
   $env:DEVHUB_MCP_TOKEN = [System.Net.NetworkCredential]::new('', $grantInput).Password
   Remove-Variable grantInput
   ```

3. AI 使用 Node.js 运行 DevHub 目录下的脚本，可用脚本绝对路径。以下项目和交接编号取自工作台的任务指令。

   ```text
   node src/agent-handoff.mjs read <projectId> <handoffId>
   node src/agent-handoff.mjs check <projectId> <handoffId>
   node src/agent-handoff.mjs submit report.json
   ```

   `read` 读取当前交接。读取失败时，用带编号的 `check` 核对当前交接和修订，成功返回 `status: current`。无参数 `check` 用于核对授权项目。两种检查都不会产生读取记录。`submit` 返回入库回执，也支持从标准输入读一份 JSON（`submit -`）。原报告重试会返回同一个 `deliveryId`。需要向负责人提问、读取答复或取回退修附件时，用工作台或 MCP。
4. 在任务页查看目前的读取或回传状态。收到回传后点「查看 AI 回传」，继续核对产物与证据。结束后可在「交接文件与授权」撤销，并关闭专用终端。

命令路径要求客户端的终端能访问同机的 `127.0.0.1`。若普通终端检查成功而客户端终端连接失败，使用已配置的 MCP 或手工交接，继续原任务。若交接被替换或授权失效，改用负责人提供的当前交接。回传超时先在任务页核对原回执。

## 使用本机 MCP 回传

1. 在同一台机器启动 DevHub。在已经准备交接的任务里展开「交给 AI 与导入结果 → 连接本机 AI」，点「用 MCP 交接」。授权一小时内有效，只覆盖签发时的交接。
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

**`0.173.0-alpha.4.1` 隔离续验。** 同一实例的普通进程检查授权通过。前次受限 shell 无法连接本机端口，这次用真实 Codex 的 MCP 读取并单次回传合成领料任务。回执重开数据库后仍可查。[验收记录](../验收记录.md#2026-12-03--隔离-skill-试用与交接排查)

## 腾讯 WorkBuddy

在合成工作空间里打开「新建任务 → ＋ → 模式 → 仅问答」，粘贴 DevHub 生成的任务说明。收到 JSON 后，按手工交接步骤导入原任务。这条路径适合先验证理解和回报格式。[WorkBuddy 官方任务栏指南](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Task-Bar)

**已测桌面版 `5.9.3`。** 实际问答返回了合成日期去重结果，报告在 DevHub 中登记为待复查。同一份报告导入两次沿用同一个回执。WorkBuddy 随附 CLI 通过独立的临时配置完成了 MCP 握手，显示已连接。另用标准 MCP 客户端核对了工具调用、重复回报和任务授权。

**桌面版 `5.11.3` 复验。** 隔离项目使用 `.workbuddy/mcp.json` 时，桌面没有启动试验桥接，测试指令显示后发送按钮仍不可用。此前随附 CLI 用默认厂商模型时要求登录。桌面自动回传仍待验证。[WorkBuddy 项目级 MCP 配置](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide) · [WorkBuddy Code CLI MCP 指南](https://www.codebuddy.cn/docs/cli/mcp)

**随附 CLI `2.176.0` 隔离续验。** 使用实际客户端和本机固定模型响应，默认延迟加载导致首次请求未获得 MCP 工具。在此项目的 `mcpServers.devhub` 中设置 `"alwaysLoad": true`（也可使用文档提供的 `"defer_loading": false`），明确授权读取和回传两个工具。复验读取成功，两次同内容提交只留下一个待复查回执，重开后仍存在。运行前在实际客户端确认本机 MCP 就绪。[首轮 MCP 加载状态](https://www.codebuddy.cn/docs/cli/mcp-first-run-status)

**本机命令也已复验。** 随附 CLI 的单次 `-p` 模式拒绝了本轮读取与写回操作。改用官方 `stream-json` 常驻方式，逐条授权当前任务的读取命令、回传指定报告的命令。固定模型响应触发了实际本机调用，原样重试返回同一交付。此项使用独立合成工作区和本机固定响应。[命令权限规则](https://www.codebuddy.cn/docs/cli/permissions)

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

**已测桌面版附带 CLI `0.2.2-rc.1` 和官方 npm CLI `0.2.2-rc.5`。** 两个版本都通过真实 MCP 读取指定功能，提交方向和交付。重复回报各保留一条。跨项目读取和撤销授权后读取被拒绝。两项合成检查完成后进入待人工决定。另在桌面版附带 CLI 中复查任务改绑，旧授权读取和旧回传也被拒绝。上述 CLI 模型响应由本机固定脚本提供。

本轮在固定 DevHub 提交 `7827377` 重跑随附 CLI，读取返回 200，重复提交各返回 200，数据库仍只保存一份同编号交付。跨项目返回 404，撤权返回 401。使用本机固定模型响应。

**本机命令排查。** 同一版本能通过 ACP v1 在隔离会话里启动 PowerShell。命令报告子进程没有收到 `DEVHUB_MCP_TOKEN`，DevHub 没有收到请求。官方实现会过滤子进程继承的敏感环境变量，实测的命令工具也没有显式 `env` 参数。这一组合继续使用已验的 MCP。[Harness 子进程环境实现](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subprocess/subprocess/src/index.ts)

**桌面版 `0.2.2-rc.1` 复验。** 隔离的 Harness 数据目录和 Electron 用户数据下，桌面加载官方 MCP 插件并启动了 DevHub stdio 桥接。原生界面停在欢迎页，要求登录或添加模型 API Key。未配置模型凭据，DevHub 没有收到工具读取或交付回执。桌面真实模型推理加自动回传仍待验证。[Harness 桌面配置和首次登录](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#startup-onboarding)

## 从哪一步开始排查

| 看到的情况 | 处理办法 |
| --- | --- |
| 客户端列表没有 DevHub | 看当前项目是否加载了这份配置。核对 Node、桥接脚本的绝对路径和环境变量传递。 |
| 找到工具，但读不到任务 | 检查本机工作台是否正在运行、端口是否一致，再确认令牌和当前交接对应，仍在有效期内。 |
| 命令能验证项目，但无法读取当前任务 | 在同一个客户端环境带项目和交接编号运行 `check`。确认返回修订与任务指令一致，再读取。 |
| Codex 显示已登录，但尚未调用 MCP 就超时 | 分开检查模型连通性与本机 MCP。若使用已有的可信 HTTP 代理，只把代理配置应用到本次 CLI 进程，令 DevHub 回环访问保持直连。[Windows 代理排查](可选集成安装.md#windows-代理排查) |
| 回传提示交接变化或报告编号冲突 | 用当前交接重读任务。原样重试保留原编号，改过报告内容时使用新编号。手工导入可点「复制更正说明（新报告编号）」。 |
| 客户端显示已连接，任务页还没有回报 | 检查客户端是否完成 `submit_delivery`，并确认工作台开在同一任务修订。只有文本回复时，可走手工导入。 |

开发验收可运行 `npm.cmd run verify` 检查协议、版本与权限回归，再单独运行所需客户端。以上实测均使用合成任务。
