# Paseo AGY Magpie

托管 Paseo 内置 `antigravity` provider 的插件：接管与恢复 `agents.providers.antigravity.command`，通过纯 Node 24 TypeScript ACP 适配器将 AGY 接入 Magpie 网关。适配器仅使用 Node 内置模块，插件没有生产依赖或安装时的 build 步骤。

继续使用内置 provider，可保留既有 Antigravity 会话以及 Paseo 的工具映射、system prompt 注入、launch wrap 和会话环境变量。模型目录展示、变更监听与刷新调度交由 Paseo / `paseo-model-sync`；本插件不定时轮询目录，也不写入 `providers.antigravity.models`。

## 安装与前置条件

```bash
paseo plugin add git:flashzzw/paseo-agy-magpie
paseo plugin ls agy-magpie --json
```

固定版本可加 `--ref <tag-or-commit>`。Git 安装无需在 daemon 宿主机运行 `npm ci` 或安装 Python；本仓库的 npm 依赖仅用于开发和测试。

- Paseo `>=0.18.2`，适配器运行环境为 Node 24+，支持直接执行可擦除类型的 TypeScript。
- Antigravity CLI，能够运行 `agy acp`。
- Magpie 网关，以及本地 `magpie-settings.json`。
- Magpie 网关密钥文件，内容为一行原始 token；插件只保存文件路径。
- 如需统一管理目录浏览、刷新和静态覆盖清理，可搭配 `paseo-model-sync` v0.5.0+。

## 首次配置与接管

进入 **Settings → Plugins → Antigravity · Magpie**，填写 `gatewayUrl` 并检查路径。留空路径项会展示当前宿主机的默认值，高级路径与超时可以展开调整。

先点击 **测试连接**，依次检查配置、本地密钥与设置文件、Node 与 AGY 运行环境、Magpie `/v1/models` 连通性和鉴权。最后一步报告本地模型数、网关模型数、匹配数及默认模型与档位；匹配数用于诊断，不会过滤启动目录。预检使用临时配置，不替换正式 `adapter.json`。

点击 **保存并接管** 后，插件会检查启动命令，将运行配置写入私有数据目录，备份接管前的命令，更新内置 `antigravity.command`，并触发一次内置 provider 目录刷新。首次备份不会被重复应用覆盖。provider 的其他配置项和元数据生成设置会保留。

| 设置项 | 作用 | 留空时的默认值 |
| --- | --- | --- |
| `gatewayUrl` | Magpie HTTP(S) 基地址，可带路径前缀，不含凭据、查询参数或锚点 | 必填，如 `http://<magpie-host>:8790` |
| `keyFile` | 网关密钥文件路径 | `~/.config/paseo/agy-magpie.key` |
| `settingsFile` | 启动时读取的本地 Magpie 模型与档位配置 | `~/.gemini/antigravity-cli/magpie-settings.json` |
| `agyBinary` | AGY 可执行文件 | 非 Windows：`~/.local/bin/agy`；Windows：`%LOCALAPPDATA%\agy\bin\agy.exe` |
| `nodeBinary` | 执行适配器的 Node 24+ 可执行文件 | 非桌面版：daemon 的 `process.execPath`；桌面版 Electron 宿主：自动探测宿主机独立 `node`（不回退到 `Paseo.exe`，未检测到时需手动填写） |
| `profileDir` | AGY profile 根目录 | 非 Windows：`~/.local/share/paseo/antigravity-acp/profile`；Windows：AGY 默认目录 |
| `appDataDir` | profile 下的应用数据目录名，不能包含路径分隔符 | `antigravity-acp` |
| `upstreamTimeoutSeconds` | 单次上游请求的总时限，单位秒 | `300` |
| `heartbeatSeconds` | 本地 SSE 心跳间隔，单位秒 | `10` |

Command Center 提供打开设置的快捷入口。设置页的刷新按钮刷新托管状态；模型目录刷新由 Paseo / Model Sync 管理。

## 本地模型目录与插件边界

启动 `agy acp` 时只读取 `settingsFile`，不访问网关 `/v1/models`。网关暂时不可达不会阻止 ACP 启动，但本地配置和密钥文件仍须有效，生成请求也仍需网关可用。

模型配置沿用 Magpie 的 `customModelsConfig.customModels` 格式。`magpie/<完整模型 ID>` 是模型基础条目，带 `thinkingLevel` 的别名提供该模型的思考档位；顶层 `model` 选择默认别名。例如：

```json
{
  "model": "magpie/vendor/model:high",
  "customModelsConfig": {
    "customModels": {
      "magpie/vendor/model": {
        "modelName": "vendor/model",
        "label": "My Model"
      },
      "magpie/vendor/model:high": {
        "modelName": "vendor/model",
        "thinkingLevel": "high"
      }
    }
  }
}
```

必须存在基础条目；单独的档位别名不会创建一个可选模型。适配器保留完整路由 ID，并在 ACP 中提供 `magpie_thinking_level`。默认别名缺失或无法匹配时，回退到排序后的第一个本地模型与 Auto 档位。

- `paseo-agy-magpie`：负责 command 接管/恢复、profile 隔离、AGY ↔ Magpie 协议桥接与搜索 MCP 合并。
- `paseo-model-sync`：负责目录展示、文件变更监听、discovery refresh 调度，以及遗留静态模型覆盖清理。
- Magpie Gateway：负责上游模型路由和需要的非流式转换。本适配器接受网关返回的 SSE 或一次性 JSON。

设置页检测到非空 `providers.antigravity.models` 时只给出提示；请在 Model Sync 中清理静态覆盖并使用 `discovery-refresh`，否则 Paseo 可能继续显示静态列表。

## 稳定入口与 v0.2 升级

运行文件保存在 `$PASEO_HOME/plugin-data/agy-magpie/`；未设置 `PASEO_HOME` 时使用 `~/.paseo`。

```text
plugin-data/agy-magpie/
  package.json
  launch.ts
  search-policy.ts
  adapter.json
  state.json
  runtime/<digest>/*.ts
```

`launch.ts` 和 `search-policy.ts` 是稳定入口 shim，转入内容寻址的 `runtime/<digest>/`。插件加载或升级时原子更新入口，除当前版本外保留一份历史 TypeScript runtime。含旧 Python 入口的 runtime 不会自动清理，以免尚未迁移的 command 或 hook 失效。托管命令指向稳定入口，升级无需后台改写 Paseo `config.json`。

v0.2 设置会迁移到 v2：移除 `pythonBinary`、`autoRefreshEnabled` 和 `refreshIntervalSeconds`，新增默认留空的 `nodeBinary`。旧 `runtime/<digest>/launch.py` 命令仍可识别为本插件管理；界面会提示命令待更新，重新应用即可切换 Node 入口并保留原备份。

托管期间，保存设置会同步本地 `adapter.json`，供下一次启动读取，也便于 Model Sync 监听变更。修改 `nodeBinary` 后需重新应用以更新 command。插件不会在后台覆盖外部修改的 provider 命令；出现外部覆盖时，在设置页明确选择重新接管或放弃托管。

## 还原与卸载

设置页提供三种恢复操作，并要求在界面中确认：

- **恢复备份**：恢复首次接管前的 command；原来没有自定义命令时移除覆盖。
- **恢复默认**：移除自定义 command，交回 Paseo 内置 `agy acp`。
- **放弃托管**：仅清除本插件托管记录，保留当前命令，适合接受外部修改。

恢复备份或默认会触发一次目录刷新。插件卸载或重载时不会自动还原 command；卸载前请先执行所需的恢复操作。`state.json` 损坏时无法可靠恢复原备份，界面会要求明确选择恢复默认、放弃托管或确认重新接管。

## 协议与搜索

适配器在本地 loopback 地址启动使用随机 token 的 HTTP 代理，处理 Gemini `contents` 清洗、逐回合思考档位注入、SSE 心跳、SSE/JSON 响应兼容、AGY 流式错误帧与断连取消。显式 `generateContent` 请求保留原有思考配置；`streamGenerateContent` 使用当前回合选定的档位。

新建、加载或恢复 ACP 会话时，适配器会从实际 profile 的 `config/mcp_config.json` 读取已启用的 `magpie-web-search` 配置，支持 stdio 和 Streamable HTTP。HTTP 配置接受 `url` 或兼容字段 `serverUrl`，并将 `headers` 转换为 ACP 头列表。AGY 须在初始化时声明 `mcpCapabilities.http`；未声明时返回明确的会话错误。客户端已提供同名 MCP 时沿用客户端配置，其他 MCP 保持不变。

使用本地模拟模型网关和带认证的 HTTP MCP 验证真实 AGY 链路（不消耗上游模型额度）：`node adapter/tests/smoke-agy.ts --agy <agy.exe> --delay 0 --test-search-http`。

可选搜索策略会拒绝 AGY 内置 `search_web`，引导模型使用 `magpie-web-search` 的 `web_search`。设置页按已保存配置生成安装命令：自定义 profile 使用 `<profileDir>/config/hooks.json`，不会把 hook 放入 `appDataDir`；使用 AGY 默认 profile 时按宿主路径解析。修改 profile 后先保存，再复制新命令。插件不会自动修改 hook 文件。

请在宿主机终端运行设置页给出的命令，Windows 使用 **PowerShell**。POSIX 示例：

```bash
node "${PASEO_HOME:-$HOME/.paseo}/plugin-data/agy-magpie/search-policy.ts" --install "/absolute/path/to/AGY/config/hooks.json"
```

如 Node 24 不在 PATH，使用设置页给出的 Node 绝对路径。该命令只合并 `paseo-agy-magpie-search` 的 `PreToolUse` 条目，保留其他 hook；重复运行不会重复添加。回滚时移除这个条目。旧 Python hook 不会自动迁移，请用稳定 Node 脚本重新安装。

## 手动部署适配器

无需安装插件也可运行仓库中的 `adapter/`。从 [WSL 示例](config.wsl.example.json) 或 [Windows 示例](config.windows.example.json) 复制配置到已被 Git 忽略的 `config.local.json`，替换网关与路径，然后用 Node 24+ 执行：

```bash
node adapter/launch.ts --config config.local.json --version
node adapter/launch.ts --config config.local.json --check-gateway
node adapter/launch.ts --config config.local.json acp
```

手动配置 Paseo command 时，使用 Node、`adapter/launch.ts` 和配置文件的绝对路径。手动配置中的 `agyBinary`、`keyFile`、`settingsFile` 为必填；相对文件路径按配置文件所在目录解析。`nodeBinary` 是插件设置，由启动命令选择解释器，无需写进手动 adapter 配置。

## 数据访问

- 网关密钥从 `keyFile` 读取，用于当前适配器或预检进程，不存入插件设置、状态或源码；更换密钥后需启动新进程。
- `adapter.json` 和 `state.json` 使用 `0600` 文件模式写入；Windows 实际访问权限由文件系统 ACL 决定。
- 配置修改通过 RPC 注入的 Paseo API 执行，不另建 daemon 连接，也不读取 `local-credential`。
- 模型请求发往配置的 Magpie 网关；搜索请求由已有 `magpie-web-search` MCP 配置处理。
- 日志写入 stderr，UI 错误进行脱敏；不记录网关密钥、提示词或响应正文。

## 开发与检查

```bash
npm ci
npm run sync:adapter
npm run check:generated
npm run typecheck
npm test
```

`adapter/*.ts` 是适配器源码，`server/adapter-source.ts` 由 `sync:adapter` 生成；修改源码后重新生成，不要直接编辑生成文件。测试覆盖本地目录、协议代理、ACP 中继、稳定入口、搜索 hook、托管/还原、设置迁移与预检；原生 Node 子进程测试使用临时文件和本地 fixture。

需要检查本机真实 AGY 的协议兼容性时，可运行独立冒烟脚本。它创建临时 profile、工作目录、本地模拟网关与测试 token，不使用真实 Magpie 网关；搜索测试使用本地 MCP fixture。运行结束清理临时数据，不改动现有 AGY profile 或插件安装：

```bash
node adapter/tests/smoke-agy.ts --agy /absolute/path/to/agy --delay 70
node adapter/tests/smoke-agy.ts --agy /absolute/path/to/agy --delay 0.1 --upstream-stream
node adapter/tests/smoke-agy.ts --agy /absolute/path/to/agy --delay 0.1 --test-search
```

`--delay` 的单位为秒，默认 70；第一条检查延迟 JSON 响应与思考档位，`--upstream-stream` 改用 SSE 响应，`--test-search` 检查内置搜索拦截、Magpie MCP 调用和客户端 MCP 保留。脚本成功会输出 `PASS`，失败以非零状态退出。这些本地测试不代表真实外部网关、Windows 宿主或已安装插件完成验收；相应联调应另行执行。

源码分工：`index.server.ts` 注册设置、四个 RPC 和状态订阅；`client/` 提供设置与恢复界面；`shared/` 定义契约；`server/` 管理命令、私有文件、预检与物化；`adapter/` 实现独立协议适配器。完整架构决策见 [ADR-0001](docs/adr/0001-adapter-boundary-and-node24-shim.md)。

## 许可

本项目以 MIT 许可证发布，详见 [LICENSE](LICENSE)。开发依赖保留各自的上游许可证。
