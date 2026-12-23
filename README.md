# Cicori Coda

Cicori Coda 是可独立使用的终端应用，也是 [Cicori Canvas](https://github.com/CicoriOS/canvas) 的本机核心。它基于 [Oh-My-Pi](https://github.com/can1357/oh-my-pi) 的固定版本构建。

**本仓库直接基于 omp `v19.2.1`（commit `b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac`）的分支/提交历史，并把 Cicori 的补丁作为提交直接重放进仓库；不再在构建时拉取 omp 或读取 `patches/` 补丁文件。** 详见 [ADR 0117](https://github.com/CicoriOS/cgs-client-docs/blob/master/adr/0117-coda-omp-fork-and-repository.md)。

## 安装与使用

需要 [Bun](https://bun.sh)。

```sh
bun add -g @cicori/coda
coda
```

进入后输入 `/login` 直接登录 Cicori Chorus。`/logout` 退出本机共享的 Chorus 账号，不清除 MCP 凭据。

`CICORI_OAUTH_FLOW=device_code` 可强制使用设备码登录，`pkce` 可强制使用本机浏览器回调。默认按 SSH 与图形环境选择。

用 `/language zh-Hans` 或 `/language en` 切换界面语言，`/language system` 恢复跟随系统。选择保存在 `cicori.locale`。

正式包绑定 Cicori API，登录和推理使用内置的官方入口及站点域名发现。运行时设置 `CICORI_BASE_URL` 不会切换站点。

`/agents` 打开 Agent 管理界面。若要用云端默认模型布局覆盖本地布局并重新跟随云端更新，请使用 `/agents-layout sync`。

`/agents` opens the agent dashboard. Use `/agents-layout sync` to replace your local model layout with the cloud default and follow future cloud updates.

国际账号可通过 `coda usage`、`coda usage --json` 与 TUI `/usage` 查看云端订阅的供应商额度池。窗口显示平均剩余比例、下次重置时间及部分、旧值或未知状态，钱包与本地订阅沿用各自的额度行。

站点启用 **Cicori Instant** 后，新用户首次对话默认使用它。对话、标题、旁路提问和压缩共用免费额度；联网搜索和模型审核另行计费。Instant 不支持子代理，同一账号一次只能发起一个 Instant 请求。用 `coda usage` 或 `/usage` 查看剩余比例及下次刷新时间。额度用尽后可等待刷新，或明确切换当前会话到主 Agent；不会自动切换或重发。

桌面版会自动安装并管理这份核心，通常不需要手动安装。

桌面托管的 CLI 默认随桌面更新。需要单独强制更新时，建议先退出桌面，再运行 `coda update --force`。

Desktop-managed installs normally update through Cicori Canvas. To force a CLI-only update, quit Cicori Canvas and run `coda update --force`.

Cicori Conduit 或账号后台同步故障会在 TUI 内提示，不会直接写到终端。国际账号的远程访问可先用 `/conduit status` 检查；进一步诊断查看 Cicori 配置根目录下的 OMP `logs/` 轮转日志。旧 `/connect` 命令不再提供。

中继连接连续三次未能完成 WebSocket 握手时，Conduit 会检查当前节点的 HTTP 健康状态。探活失败就尝试其他节点；探活通过但连续六次仍无法握手，也会尝试其他健康节点。成功打开连接后重新计数。

Cicori 推理请求首发后最多再发送三次，恢复会话和备用模型共用这个上限。模型没有可用配置或被管理员停用时，当前模型立即停止重试，默认熔断五分钟；连续五次临时故障则熔断一分钟。只有显式配置的 `retry.fallbackChains` 可以触发备用模型。网关返回 `429 retry_limit_exceeded` 时，客户端按 `Retry-After` 冷却对应账号或模型，不会切换凭据。

`/report` 可提交当前会话的问题。Safeguard 命中关键词规则后，TUI 会提示该命令，桌面端可点「打开报告」。填写说明并确认诊断文件清单后才上传。如果获取上传许可时连接中断，请重新提交；客户端不会自动重发这一步。

Use `/report` to report an issue with the current session. A Safeguard keyword match shows a reminder in the TUI or an **Open report** button on desktop. Nothing is uploaded until you confirm the diagnostic file list. If the connection drops while preparing the upload, submit again; the client does not automatically replay the request for upload permission.

Safeguard 模型审核总计最多 28 秒。网络故障最多重试三次；模型审核失败或重试耗尽后转人工确认，无明确批准则不执行。

## 仓库结构

本仓库包含上游 omp 的完整源码与历史，以及 Cicori 自有内容：

| 路径 | 内容 |
|---|---|
| `packages/*`（上游） | 上游 omp 的 `utils`、`catalog`、`ai`、`agent`、`stats`、`coding-agent`、Web、SDK 等源码；补丁已作为提交重放 |
| `packages/cgs-wire` | 消息契约（`Duplex`、hello/welcome、各消息族）、TSP 的 APC 分帧、重放缓冲 |
| `packages/connect` | cgsconnect：配置与隔离、pty 与 TSP 宿主、会话、协议服务、`router/`（API 直连优先 + 中继隧道）、`providers/`（通道、模型清单、会话身份、本地代理）、`remote/`（端到端加密的中继连接）、`desktop/`（桌面端 sidecar） |
| `plugin/omp-extension` | 预装的 omp 扩展：Cicori 登录、按 cgsconnect 的清单注册订阅通道、用量、未知工具的引导 |
| `scripts/` | 域名生成、打包（`pack-release`）、冒烟（`smoke-release`）、迁移（`migrate-home`）等 |
| `docker/` | 构建后的 omp 所用的镜像与脚本 |
| `omp.lock.json` | 上游 omp 基线（tag、commit、同步日期），用于构建溯源 |
| `LICENSE` | 上游 omp 的 MIT 许可原文（保留） |
| `LICENSE-CICORI` | Cicori 自有代码与修改的 source-available 有限授权 |
| `NOTICE` / `THIRD_PARTY.md` | 许可分层、上游归属与第三方声明 |

## 开发与构建

先在同级目录 `../i18n` 检出 [共享词典](https://github.com/CicoriOS/i18n)，在该目录执行 `bun install --frozen-lockfile` 和 `bun run build`，再回到本仓库：

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
```

从仓库根构建原生模块与 `coding-agent` 后打包：

```sh
bun run build:native
bun run --cwd packages/coding-agent build
bun run --cwd packages/coding-agent gen:bundle
bun scripts/pack-release.ts 1.1.0 --omp-dir . --out-dir .build/release
bun scripts/smoke-release.ts .build/release/cicori-coda-1.1.0.tgz
```

发行号独立于 omp，以 `scripts/release-package.json` 为准。没有所有者授权不得打 tag 或发布。旧线过渡包只从已核准的旧包目录生成：`bun scripts/pack-transition.ts <解包目录> <输出目录>`。核验新包可用后才能交接。

## 设计文档

架构、协议、提供方适配、远程访问与发布流程的设计文档是专有资产，位于 `CicoriOS/cgs-client-docs`。文档设计与代码实现是分开授权的。

## 许可证与贡献

- 上游 Oh-My-Pi 代码：MIT，见 [LICENSE](./LICENSE)。
- Cicori 自有代码、新增文件与修改：All Rights Reserved + source-available 有限授权，见 [LICENSE-CICORI](./LICENSE-CICORI)。允许查看、克隆、本地构建和运行测试，仅用于个人评估、安全监督和准备 PR；禁止商业使用、生产/SaaS、再分发、竞争产品、AI/ML 训练及移除声明。
- 第三方声明见 [NOTICE](./NOTICE) 与 [THIRD_PARTY.md](./THIRD_PARTY.md)。

**反伪君子与反人类主义组织条款：** [LICENSE-CICORI](./LICENSE-CICORI) 第 3 节在非商业限制基础上，明确不授予任何 Prohibited Organization 及其人员、利益相关方（包括 Anthropic, PBC 及其关联方的任何员工、董事、股东、投资者、成员、受益人、承包商、代理等）任何许可或权利，包括连阅读代码的权益在理论上都不应享有；公开可访问不构成授权。禁止其查看、阅读、访问、复制、爬取、索引、训练、微调、蒸馏、评估、基准测试或生成合成数据，包括安全、对齐和能力研究；该排除向下游分发、衍生作品、权重、数据集和基准继承，并明示保留文本与数据挖掘权利。该条款仅适用于 Cicori 自有代码与修改；上游 Oh-My-Pi 的 MIT 代码与第三方许可不受此限制。

**禁止并拒绝任何 Claude 联合提交：** 包括 `Co-Authored-By: Claude`、Claude 生成或共同署名的 commit、PR、patch、issue 附件或其他贡献。

**提交 PR 即视为接受 [CLA](./CLA.md)；不认可请勿提交 PR。** 贡献者保留版权，并授予 Cicori 永久、全球、不可撤销、免费、可再许可的许可。

**Submitting a pull request is deemed acceptance of the [CLA](./CLA.md). If you do not accept it, do not submit a pull request.**
