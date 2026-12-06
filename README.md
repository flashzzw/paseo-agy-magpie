# Paseo AGY Magpie

托管 Paseo 内置 `antigravity` provider 的插件：自动将 `agents.providers.antigravity.command` 指向本插件物化的 Python ACP 适配器，使内置 Antigravity 从 Magpie 网关获取模型与推理档位，并在插件后台定时刷新模型目录，同时保留一键还原。

与注册独立 provider 相比，托管内置 `antigravity` 可以直接沿用既有 Antigravity 会话，并完整保留 Paseo 内置 `antigravity` 的工具映射、system prompt 注入、launch wrap 与会话环境变量等能力；不再需要手工维护 `watch.mjs`、systemd 服务或 Windows 计划任务。

底层的 Python ACP 适配器（`adapter/launch.py` 与 `adapter/agy_magpie/`）保留原有全部行为：模型目录交集、完整路由 ID、推理档位注入、SSE 心跳、错误透传、取消关闭上游、合并 `magpie-web-search` MCP。

## 从 Git 安装

```bash
paseo plugin add git:flashzzw/paseo-agy-magpie
```

Paseo 会拉取仓库、校验 `paseo-plugin.json`、提示信任插件，并执行清单中声明的准备命令：

```bash
npm ci --omit=dev --ignore-scripts
```

该准备步骤仅安装后台连接本机 Paseo daemon 所需的生产依赖（`@getpaseo/client` 与 `ws`），依赖树由提交的 `package-lock.json` 锁定。Python 适配器仅使用 Python 标准库。固定版本可加 `--ref <tag-or-commit>`。

安装后检查状态：

```bash
paseo plugin ls agy-magpie --json
```

## 前置条件

- Paseo `>=0.18.2`（在 0.18.2 上验证）。
- daemon 宿主机 PATH 上存在 `npm`（用于 Git 安装时的 `npm ci --omit=dev --ignore-scripts`）。
- Antigravity CLI，能够运行 `agy acp`。
- Python 3.10+（适配器只用标准库）。
- 一个可用的 Magpie 网关，以及 AGY 使用的 `magpie-settings.json`。
- 一个 Magpie 网关密钥文件，内容为一行原始 token。

## 首次配置与启用

安装启用后，进入 Paseo 的 **Settings → Plugins → Antigravity · Magpie**：

1. 填写核心连接配置（至少填写 `gatewayUrl`，留空路径项会直接展示当前宿主机实际生效的默认路径，高级路径与超时可在「高级路径与超时设置」中按需展开调整）。
2. 可先点击 **测试连接** 执行四步预检（配置格式 → 本地密钥与设置文件 → Python 与 AGY 运行环境 → Magpie 网关与模型交集），预检使用独立临时配置，不改动正式 `adapter.json`。
3. 确认无误后点击 **保存并接管**（或 **接管内置 Antigravity**）。

插件会依次完成：

1. 将内嵌 Python 适配器物化到 `~/.paseo/plugin-data/agy-magpie/runtime/<digest>/`（遵循 `PASEO_HOME`）。
2. 将解析后的运行配置写入 `~/.paseo/plugin-data/agy-magpie/adapter.json`（权限 `0600`）。
3. 预检 `pythonBinary` 与 `agyBinary`（运行 `launch.py --config adapter.json --version`），避免写入损坏的启动命令。
4. 首次接管前把当前 `agents.providers.antigravity.command` 备份到 `plugin-data/agy-magpie/state.json`（只保留原始值，重复应用或升级插件不会覆盖该备份）。
5. 通过 Paseo 配置接口写入 `agents.providers.antigravity.command`，同时保留 `antigravity` 下原有的其他字段（如 `additionalModels`、`enabled`、`paseoTools` 等）。
6. 立即探测 Magpie 模型目录并刷新 Paseo 内置 `antigravity` 目录。

| 设置项 | 说明 | 默认（留空） |
| --- | --- | --- |
| `gatewayUrl` | Magpie 网关基地址（支持可选路径前缀，自动去除尾斜杠；不含凭据、查询参数或锚点），例如 `http://<magpie-host>:8790`。必填。 | 无 |
| `keyFile` | 网关密钥文件路径。**只保存路径，不保存密钥本身。** | `~/.config/paseo/agy-magpie.key` |
| `settingsFile` | AGY 使用的 Magpie 设置文件，用于计算模型交集。 | `~/.gemini/antigravity-cli/magpie-settings.json` |
| `agyBinary` | AGY 可执行文件。 | Linux `~/.local/bin/agy`；Windows `%LOCALAPPDATA%\agy\bin\agy.exe` |
| `pythonBinary` | Python 解释器。 | Linux `/usr/bin/python3`；Windows `python.exe` |
| `profileDir` | AGY profile 目录；留空使用下面默认。 | Linux `~/.local/share/paseo/antigravity-acp/profile`；Windows 用 AGY 默认 |
| `appDataDir` | AGY `appDataDir`，单个目录名。 | `antigravity-acp` |
| `upstreamTimeoutSeconds` | 单次生成到 Magpie 的总时限（秒）。 | `300` |
| `heartbeatSeconds` | 等待上游时的本地 SSE 心跳间隔（秒）。 | `10` |
| `autoRefreshEnabled` | 托管期间是否在插件后台定时检查并刷新模型目录。 | `true` |
| `refreshIntervalSeconds` | 后台检查间隔（秒），最小 15 秒。 | `60` |

## 后台目录刷新与升级自愈

- 托管启用且 `autoRefreshEnabled` 开启时，插件在 daemon 子进程内按 `refreshIntervalSeconds` 运行 `launch.py --config adapter.json --catalog-json` 计算目录快照哈希。
- 仅在 **启动后首次检查**、**快照发生变化** 或 **上次刷新失败待重试** 时调用本机 Paseo SDK 刷新内置 `antigravity`，避免无意义刷新；设置页会通过订阅实时接收后台更新，也可在设置页点击 **立即刷新目录** 或通过 Command Center 快捷命令手动触发。
- 通过 `paseo plugin update agy-magpie` 升级插件后，若内置 `antigravity.command` 仍指向本插件旧版本物化目录，插件启动时会自动将其更新到新版本的 `runtime/<digest>/launch.py`，无需重新接管。
- 如果 `antigravity.command` 被外部手工改成其他命令，插件会进入 `external_override` 状态，暂停后台自动覆盖；用户可在设置页二次确认后选择 **重新接管**、**放弃托管（保留当前外部命令）** 或 **一键还原**。

## 一键还原与卸载

在设置页点击 **一键还原内置 Antigravity**（或 **一键还原接管前配置**）：

- 若接管前原本没有自定义 `command`，插件会安全移除 `agents.providers.antigravity.command` 覆盖，恢复 Paseo 默认内置 `agy acp`，同时保留 `antigravity` 下的其他字段及 `metadataGeneration` 引用。
- 若接管前存在手工自定义 `command`（例如从旧手工部署迁移而来），默认恢复为该备份命令；设置页也提供 **恢复 Paseo 默认内置（清除 command）** 选项，直接回到默认 `agy acp`。
- 还原完成后自动触发一次内置 `antigravity` 目录刷新，并停止后台轮询。

> **注意**：daemon 重启或 `paseo plugin reload` 不会还原 `antigravity.command`。准备彻底卸载插件前，请先在设置页点击一次 **一键还原**，再执行 `paseo plugin remove agy-magpie`。

## 从旧手工部署迁移

如果你此前手工修改过 `config.json` 的 `antigravity.command` 并运行了独立的 `watch.mjs`（systemd 用户服务或 Windows 计划任务）：

1. 停用旧的外部 watcher（Linux：`systemctl --user disable --now paseo-agy-magpie-catalog.service`；Windows：`Stop-ScheduledTask` / `Disable-ScheduledTask`）。
2. 安装本插件，在设置页填写相同配置并点击 **保存并接管内置 Antigravity**。插件会自动备份旧命令并接管内置 `antigravity`。
3. 确认新会话与既有会话正常后，即可删除不再使用的旧手工脚本目录。

## 行为要点

- 模型目录来自 Magpie `/v1/models`，与本机 `magpie-settings.json` 中为 AGY 选择的模型取交集；模型使用完整的路由 ID。切换模型时 ACP 提供对应的推理档位，选择在每轮开始时确定。
- `streamGenerateContent` 先向 `agy` 提交本地 SSE 响应头，等待 Magpie 时按 `heartbeatSeconds` 发送注释心跳。Magpie 返回一次性 JSON 时转换为一个完整事件；已经是 SSE 时保留完整事件。适配器只给流式生成注入选定的推理档位，保留显式 `generateContent` 请求原有的档位。取消会关闭到 Magpie 的上游连接。
- 普通 HTTP 透传 Magpie 的错误状态码和响应体；流式请求使用 AGY 支持的 JSON 错误行，保留上游状态码与结构化错误详情。
- 合并 `magpie-web-search` MCP：在新建、加载或恢复 ACP 会话时按需并入 Paseo 传入的 MCP 清单。

### Magpie 搜索策略

可将 AGY 内置 `search_web` 路由到 Magpie MCP 的搜索策略仍由 `adapter/search_policy.py` 安装。在 AGY 实际使用的配置目录运行：

```bash
python3 adapter/search_policy.py --install <AGY config 目录>/hooks.json
```

脚本只合并一个 `PreToolUse` 条目，拒绝内置 `search_web` 并引导 AGY 通过 `magpie-web-search` 的 `web_search`。回滚时从 `hooks.json` 移除 `paseo-agy-magpie-search` 条目。

## 备选：不装插件手动部署适配器

仓库仍保留独立的 `adapter/` 源码与示例配置（`config.wsl.example.json`、`config.windows.example.json`）。将示例复制为 `config.local.json`（已被 `.gitignore` 忽略），手动配置 `agents.providers.antigravity.command` 指向 `adapter/launch.py` 即可离线运行。

## 数据访问与安全

- 密钥只从 `keyFile` 指向的文件读取，不写入插件源码、设置文档、`state.json`、日志或对话内容。
- 运行配置 `adapter.json` 与托管状态 `state.json` 保存在 `$PASEO_HOME/plugin-data/agy-magpie/`，权限 `0600`。
- 后台目录刷新仅通过本机 `$PASEO_HOME/paseo.pid` 与 `local-credential` 连接本机 Paseo daemon（并校验 `serverId`），不会向非本机地址发送凭据。
- 提示词与工具结果按用户请求发送到 `gatewayUrl` 指定的 Magpie 网关；本插件不向其他外部地址发送数据。
- 适配器日志写入 stderr，只记录请求关联信息，不记录密钥、提示词或响应正文；插件向 UI 返回的错误会先过滤潜在 token/key 片段。

## 开发与检查

```bash
npm ci
npm run check:generated   # 校验 server/adapter-source.ts 与 adapter/ 同步
npm run typecheck
npm test                  # 适配器嵌入校验 + 托管/还原/配置/轮询测试
cd adapter && python3 -m unittest discover -s tests -v
```

`adapter/` 下的 Python 源码是唯一来源；`server/adapter-source.ts` 由 `npm run sync:adapter` 从它生成并提交，Paseo 运行时把源码物化到私有目录后启动。修改 Python 后请重新生成，不要直接编辑生成文件。

原生 AGY 冒烟测试（需要本机 `agy`，使用临时目录与本地模拟网关，不影响现有会话）：

```bash
cd adapter
python3 -B tests/smoke_agy.py --agy /absolute/path/to/agy --delay 90
python3 -B tests/smoke_agy.py --agy /absolute/path/to/agy --delay 0.1 --test-search
```

## 目录结构

| 路径 | 用途 |
| --- | --- |
| `paseo-plugin.json` | 插件清单（ID、名称、描述、翻译、build 步骤、Paseo 版本要求） |
| `index.server.ts` | 装配根：注册 host 设置、5 个托管/预检 RPC、实时状态订阅与后台刷新协调 |
| `index.client.tsx`、`client/` | 设置页与 Command Center 快捷命令，含中英双语、状态总览、四步预检、分层配置、内联二次确认与模型目录浏览 |
| `shared/settings.ts`、`shared/rpc.ts`、`shared/validation.ts` | Zod 设置/RPC/订阅契约与跨端统一校验 |
| `server/manager.ts`、`server/status.ts`、`server/provider-control.ts` | 串行事务协调、纯函数状态派生、Paseo provider 两阶段补丁控制与四步预检 |
| `server/watcher.ts`、`server/paths.ts`、`server/error-utils.ts` | 后台目录轮询调度器（失败退避与外部覆盖挂起）、统一路径布局与错误脱敏 |
| `server/connection.ts`、`server/windows-pipe.ts` | 严格本机校验的 Paseo daemon 短连接（含 Windows 命名管道支持） |
| `server/config.ts`、`server/state.ts`、`server/probe.ts` | 配置解析与 `0600` 写入、防静默丢备份的状态存储、适配器版本与目录探测 |
| `server/materialize.ts`、`server/adapter-source.ts`、`server/sync-adapter.mjs` | Python 适配器源码生成（统一 LF）、校验与内容寻址物化（含旧版本清理） |
| `adapter/` | Python ACP 适配器源码（`launch.py`、`agy_magpie/{config,catalog,acp,gemini,proxy}.py`）、搜索策略与测试 |

## 许可

本项目以 MIT 许可证发布，详见 [LICENSE](LICENSE)。代码为本项目原创实现；开发与运行依赖保留其各自的上游许可证。
