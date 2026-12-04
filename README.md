# Paseo AGY Magpie

把 Antigravity CLI（`agy`）通过 Magpie 网关接入 Paseo 的 provider 插件。插件注册一个独立 provider「Antigravity · Magpie」（ID `agy-magpie`），不再依赖修改 Paseo 内置 `antigravity` 的 `command`。模型目录来自 Magpie 的 `/v1/models`，与本机 `magpie-settings.json` 为 AGY 选择的模型取交集；每个模型使用带路由前缀的完整 ID，并暴露 Magpie 的推理档位。

底层的 Python ACP 适配器（`adapter/launch.py` 与 `adapter/agy_magpie/`）保留原有全部行为：模型目录交集、完整路由 ID、推理档位注入、SSE 心跳、错误透传、取消关闭上游、合并 `magpie-web-search` MCP。

## 从 Git 安装

```bash
paseo plugin add git:flashzzw/paseo-agy-magpie
```

Paseo 会拉取仓库、校验 `paseo-plugin.json` 并提示信任插件。插件 ID 与 provider ID 都是 `agy-magpie`。固定版本可加 `#<tag-or-commit>`。

安装后检查状态：

```bash
paseo plugin ls agy-magpie --json
```

插件没有生产 npm 运行时依赖：宿主提供 `@getpaseo/plugin`、React、React Native 与 zod，Python 适配器只用标准库，因此安装不需要 `build` 步骤。`@getpaseo/plugin`、TypeScript 等只是开发期用于类型检查。

## 前置条件

- Paseo `>=0.18.2`（在 0.18.2 上验证）。
- Antigravity CLI，能够运行 `agy acp`。
- Python 3.10+（适配器只用标准库）。
- 一个可用的 Magpie 网关，以及 AGY 使用的 `magpie-settings.json`。
- 一个 Magpie 网关密钥文件，内容为一行原始 token。

## 首次配置

安装启用后，进入 Paseo 的 **Settings → Plugins → Antigravity · Magpie**，填写下列设置后保存：

| 设置项 | 说明 | 默认（留空） |
| --- | --- | --- |
| `gatewayUrl` | Magpie 网关基地址，不含路径，例如 `http://<magpie-host>:8790`。必填。 | 无 |
| `keyFile` | 网关密钥文件路径。**只保存路径，不保存密钥本身。** | `~/.config/paseo/agy-magpie.key` |
| `settingsFile` | AGY 使用的 Magpie 设置文件，用于计算模型交集。 | `~/.gemini/antigravity-cli/magpie-settings.json` |
| `agyBinary` | AGY 可执行文件。 | Linux `~/.local/bin/agy`；Windows `%LOCALAPPDATA%\agy\bin\agy.exe` |
| `pythonBinary` | Python 解释器。 | Linux `/usr/bin/python3`；Windows `python.exe` |
| `profileDir` | AGY profile 目录；留空使用下面默认。 | Linux `~/.local/share/paseo/antigravity-acp/profile`；Windows 用 AGY 默认 |
| `appDataDir` | AGY `appDataDir`，单个目录名。 | `antigravity-acp` |
| `upstreamTimeoutSeconds` | 单次生成到 Magpie 的总时限（秒）。 | `300` |
| `heartbeatSeconds` | 等待上游时的本地 SSE 心跳间隔（秒）。 | `10` |

密钥文件的相对路径按运行用户主目录展开；建议将其权限限制为仅当前用户可读（例如 `chmod 600`）。保存设置后，插件会在私有目录 `~/.paseo/plugin-data/agy-magpie/adapter.json`（遵循 `PASEO_HOME`）以 `0600` 权限写入适配器运行配置；**不会**写回 `~/.paseo/config.json`。

保存或修改设置后，刷新该 provider 的模型目录，并新建会话验证。已打开的会话需要重开才会使用新配置。

## 行为要点

- 模型目录来自 Magpie `/v1/models`，与本机 `magpie-settings.json` 中为 AGY 选择的模型取交集；模型使用完整的路由 ID。切换模型时 ACP 提供对应的推理档位，选择在每轮开始时确定。
- `streamGenerateContent` 先向 `agy` 提交本地 SSE 响应头，等待 Magpie 时按 `heartbeatSeconds` 发送注释心跳。Magpie 返回一次性 JSON 时转换为一个完整事件；已经是 SSE 时保留完整事件。适配器只给流式生成注入选定的推理档位，保留显式 `generateContent` 请求原有的档位。取消会关闭到 Magpie 的上游连接。
- 普通 HTTP 透传 Magpie 的错误状态码和响应体；流式请求使用 AGY 支持的 JSON 错误行，保留上游状态码与结构化错误详情。
- 合并 `magpie-web-search` MCP：在新建、加载或恢复 ACP 会话时按需并入 Paseo 传入的 MCP 清单。可将 AGY 内置 `search_web` 路由到 Magpie MCP 的搜索策略仍由 `adapter/search_policy.py` 安装（见下）。

## 与旧内置 Antigravity 接入方式的关系

旧方案是覆盖 Paseo 内置 `antigravity` provider 的 `command`，让它运行 `python launch.py --config config.local.json acp`，并用 `watch.mjs` 定时刷新内置目录。本插件改为注册独立 provider，模型目录通过 ACP 会话由适配器实时提供，因此：

- 不再需要 `watch.mjs`（已移除）。内置 `antigravity` 的目录刷新依赖静态配置，而 provider 插件在打开或刷新时会重新发现目录。
- **不要同时启用**旧 command 覆盖与本插件，否则会出现两个指向同一 `agy` 的 provider。迁移时移除 `~/.paseo/config.json` 中 `agents.providers.antigravity.command` 的覆盖（以及仅为手工目录准备的 `antigravity.models`、`additionalModels` 或 `PASEO_MAGPIE_XHIGH_MODELS`），再 `paseo reload`。

回滚：禁用或移除本插件（`paseo plugin disable agy-magpie` / `paseo plugin remove agy-magpie`），恢复该宿主原来的内置 `antigravity.command`，再按 Paseo 的 reload 结果操作。适配器和设置文件不受影响。

## 备选：手动部署适配器

如果不想用插件，仍可手动运行同一份适配器源码。把 `adapter/` 目录部署到宿主可读的位置，将 `config.wsl.example.json` 或 `config.windows.example.json` 复制为 `config.local.json`（已被 `.gitignore` 忽略），核对网关地址与路径：

```json
{
  "gatewayUrl": "http://<magpie-host>:8790",
  "keyFile": "~/.config/paseo/agy-magpie.key",
  "settingsFile": "~/.gemini/antigravity-cli/magpie-settings.json",
  "agyBinary": "~/.local/bin/agy",
  "profileDir": "~/.local/share/paseo/antigravity-acp/profile",
  "appDataDir": "antigravity-acp"
}
```

然后覆盖该宿主 `~/.paseo/config.json` 中内置 `antigravity` 的 `command`：

```json
[
  "/usr/bin/python3",
  "/path/to/paseo-agy-magpie/adapter/launch.py",
  "--config",
  "/path/to/paseo-agy-magpie/config.local.json",
  "acp"
]
```

先运行 `python3 adapter/launch.py --config /path/to/config.local.json --version` 与 `--catalog-json` 做离线检查，再 `paseo reload`。这是插件出现之前的接入方式，仅作备选。

### Magpie 搜索策略

在 AGY 实际使用的配置目录运行：

```bash
python3 adapter/search_policy.py --install <AGY config 目录>/hooks.json
```

脚本只合并一个 `PreToolUse` 条目，拒绝内置 `search_web` 并引导 AGY 通过 `magpie-web-search` 的 `web_search`。回滚时从 `hooks.json` 移除 `paseo-agy-magpie-search` 条目。

## 数据访问

- 密钥只从 `keyFile` 指向的文件读取，不写入插件源码、设置文档、日志或对话内容。
- 适配器运行配置写在 Paseo 的私有数据目录（`plugin-data/agy-magpie/`），权限 `0600`。
- 提示词与工具结果按用户请求发送到 `gatewayUrl` 指定的 Magpie 网关；本插件不向其他地址发送数据。
- 适配器日志写入 stderr（作为 daemon 子进程输出），只记录请求关联信息，不记录密钥、提示词或响应正文。

## 开发与检查

```bash
npm ci
npm run check:generated   # 校验 server/adapter-source.ts 与 adapter/ 同步
npm run typecheck
npm test                  # Node：适配器源码生成物校验
cd adapter && python3 -m unittest discover -s tests -v
```

`adapter/` 下的 Python 源码是唯一来源；`server/adapter-source.ts` 由 `npm run sync:adapter` 从它生成并提交，Paseo 运行时把源码物化到私有目录后启动，因此 Git 安装后的 checkout 不依赖额外路径即可运行。修改 Python 后请重新生成，不要直接编辑生成文件。

原生 AGY 冒烟测试（需要本机 `agy`，使用临时目录与本地模拟网关，不影响现有会话）：

```bash
cd adapter
python3 -B tests/smoke_agy.py --agy /absolute/path/to/agy --delay 90
python3 -B tests/smoke_agy.py --agy /absolute/path/to/agy --delay 0.1 --test-search
```

## 目录结构

| 路径 | 用途 |
| --- | --- |
| `paseo-plugin.json` | 插件清单（ID、名称、描述、Paseo 版本要求） |
| `index.server.ts` | 注册 `agy-magpie` provider，物化并启动 Python 适配器 |
| `index.client.tsx`、`client/settings.tsx` | 设置界面（`addSettingsScreen`），使用 `registerSettings` 持久化 |
| `shared/settings.ts` | Zod 设置契约与公开值 |
| `server/connector.ts` | 用当前设置写配置并启动 `python launch.py ... acp`，桥接 ACP 的 JSON-RPC stdio |
| `server/config.ts` | 设置校验、默认值解析、运行配置写入（`0600`） |
| `server/materialize.ts` | 把内嵌适配器源码写入内容寻址的私有运行时目录 |
| `server/adapter-source.ts` | 由 `adapter/` 生成的嵌入资源（提交产物） |
| `server/sync-adapter.mjs` | 生成并校验 `adapter-source.ts` |
| `adapter/` | Python ACP 适配器源码、搜索策略与测试 |

## 兼容性与限制

- 在 Paseo `0.18.2` 上验证；AGY 升级后应重新确认流内错误格式与心跳行为。
- provider 通过 `connector` 自行启动适配器进程，因此不支持 ACP 的 launch wrap（`session.launch_wrap`），也不接收会话级的环境变量覆盖；适配器进程沿用 daemon 环境并为 AGY 注入网关变量。需要 launch wrap 时请用 `agents.providers["agy-magpie"].command` 覆盖为标准命令式启动。
- 上游服务的可用性、配额与计费由 Magpie 网关决定。
- Windows 分支按上表默认值；其他安装布局请在设置中填写绝对路径。

## 许可

本项目以 MIT 许可证发布，详见 [LICENSE](LICENSE)。代码为本项目原创实现；运行时仅依赖 Python 标准库与 Paseo 提供的插件 SDK，开发依赖保留其各自的上游许可证。
