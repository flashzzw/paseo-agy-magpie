# Antigravity · Magpie

使用纯 Node 24 TypeScript ACP 适配器，让 Paseo 内置 Antigravity 通过 Magpie 网关运行。插件管理 provider 命令的接管与恢复，保留既有 Antigravity 会话和内置 provider 行为，没有生产依赖或安装时的 build 步骤。

## 工作方式

插件将适配器物化到 Paseo 数据目录的 `plugin-data/agy-magpie/`。应用托管时，检查 Node/AGY 启动命令，首次备份原 command，写入适配器配置，仅更新 `agents.providers.antigravity.command`，并触发一次 provider 目录刷新。

ACP 启动从本地 `magpie-settings.json` 读取模型列表与思考档位，并通过按网关隔离的本地标签缓存（`plugin-data/agy-magpie/model-labels.json`，优先级为本地 `label` > `magpie_label` > `display_name` > `name` > 模型 ID）补齐缺失的显示名。全部模型自带本地标签或命中缓存时零阻塞网络请求；仅在缓存未命中时发起不超过 800 ms 的 `/v1/models` 补拉并落盘，超时或离线自动静默回退模型 ID。本地配置和密钥文件必须有效；生成请求仍需网关可用。

协议桥接负责 Gemini contents 清洗、逐回合思考档位、SSE 心跳、SSE/JSON 响应兼容、上游错误与取消、profile 隔离，以及将已有 `magpie-web-search` MCP 配置合并进 ACP 会话。搜索支持 stdio 和 Streamable HTTP（`url` 或 `serverUrl`，含 headers）；注入 HTTP 配置前检查 AGY 声明的 HTTP MCP 能力，客户端已提供的同名条目优先。非流式转换由 Magpie 网关负责。

模型目录展示、文件监听与 discovery refresh 调度交由 Paseo / Model Sync。本插件不轮询目录，也不写入 `providers.antigravity.models`；发现非空静态覆盖时，设置页会提示前往 Model Sync 清理。

## 配置准备

- Paseo 0.18.2 或更高版本，以及 Node 24+ 适配器运行环境；安装无需宿主 npm 准备步骤或 Python。
- 支持 `agy acp` 的 Antigravity CLI。
- Magpie 网关、本地 token 文件，以及包含 `magpie/<模型 ID>` 基础条目和可选思考档位别名的 `magpie-settings.json`。
- 可选搭配 `paseo-model-sync` v0.5.0+，统一管理模型目录。

进入 **Settings → Plugins → Antigravity · Magpie**，填写 `gatewayUrl`，检查文件路径、`nodeBinary`、profile 与超时。`nodeBinary` 留空时，非桌面版复用 daemon 的 Node 可执行文件；桌面版（Electron 宿主）自动探测宿主机独立 Node 24+，不会回退到 `Paseo.exe`（未检测到时需手动填写）。点击 **测试连接**，使用临时配置检查配置格式、本地文件、Node 24+/AGY 启动（剥离 `ELECTRON_RUN_AS_NODE`）与网关鉴权。模型匹配数量用于诊断，不会过滤启动目录。

确认后应用托管。恢复区支持还原原始命令、恢复内置默认命令，或放弃托管并保留当前命令。遇到外部 command 修改时，需明确选择后才能重新接管。Command Center 提供打开设置的快捷入口。

## 升级与搜索策略

稳定的 `launch.ts` 和 `search-policy.ts` 入口指向内容寻址 runtime。插件升级原子更新入口，除当前版本外保留一份历史 TypeScript runtime，无需后台改写 Paseo 配置。旧 Python runtime 不会自动清理，以保留尚未迁移的 command 和 hook 路径。保存设置同步本地 `adapter.json`；更换 Node 可执行文件后需重新应用 command。

v0.2 设置自动迁移到 Node 运行时，并移除过时的 Python 和目录轮询设置。旧托管 Python 路径会被识别为待更新命令；重新应用后切换到稳定 Node 入口，同时保留原备份。

设置页还展示稳定搜索 hook 路径和按已保存 profile 生成的 `--install` 命令。自定义 profile 使用 `<profileDir>/config/hooks.json`，与 `appDataDir` 无关；默认 profile 按宿主路径解析。修改 profile 后先保存，再复制命令。如需拒绝内置 `search_web` 并引导模型使用 Magpie 的 `web_search`，请在宿主机终端执行安装，Windows 使用 PowerShell。安装保留其他 hook，旧 Python hook 需要重新安装；插件不会自动修改 hook 文件。

## 数据访问与限制

- 配置修改通过 Paseo 注入的 API 执行，不另建 daemon 连接，也不读取 `local-credential`。
- 每个适配器或预检进程从 `keyFile` 读取网关 token，设置只保存路径；换钥后需启动新适配器进程。
- 适配器配置和托管状态使用 `0600` 文件模式写入；Windows 实际访问权限由文件系统 ACL 决定。
- 模型请求发往配置的 Magpie 网关，搜索请求使用已有 MCP 配置。
- 卸载前请先恢复所需 provider 命令。插件退出不会自动还原；放弃托管会保留当前 command。
- 网关可用性和配额取决于外部服务。本地 fixture 测试不能替代真实 AGY/网关联调或 Windows 宿主验证。

默认路径、本地模型格式、手动适配器命令和开发检查详见 README；其中还包含使用真实 AGY 可执行文件与本地模拟网关的可选 `adapter/tests/smoke-agy.ts` 冒烟测试。这些检查不会安装、重载或发布插件。
