# Antigravity · Magpie

托管 Paseo 内置的 Antigravity provider，使 `agy acp` 通过 Magpie 模型网关运行，在插件后台自动刷新模型目录，并支持一键还原原有配置。

## 工作方式

插件内嵌一份 Python ACP 适配器，运行时物化到 Paseo 私有数据目录（`plugin-data/agy-magpie/`）。点击应用后，插件会先检查配置的 Python 与 Antigravity CLI 可执行文件，备份接管前的 `agents.providers.antigravity.command`（若有），以仅当前用户可读权限（`0600`）写入 `adapter.json`，再通过 Paseo 配置接口更新 `agents.providers.antigravity.command`，同时保留该 provider 下的其他字段。

托管期间仍由 Paseo 内置 Antigravity 运行，因此既有 Antigravity 会话可直接延续，并保留内置工具映射、launch wrap 与会话环境变量。适配器从 Magpie `/v1/models` 读取模型并与 `magpie-settings.json` 取交集，保留完整路由 ID 与推理档位，在网关响应慢时发送本地 SSE 心跳，透传上游错误，取消回合时关闭上游连接，并在 ACP 会话中合并 `magpie-web-search` MCP。

开启后台自动刷新后，插件会定期探测目录快照，仅在首次启动、目录变化或上次失败待重试时通过本机 Paseo API 刷新内置 `antigravity`。

## 配置准备

- Paseo 0.18.2 或更高版本，daemon 宿主机具备 `npm` 以安装后台连接所需的锁定依赖（`@getpaseo/client` 与 `ws`）。
- 可运行 `agy acp` 的 Antigravity CLI。
- Python 3.10 或更高版本（仅使用标准库）。
- 可访问的 Magpie 网关及其 `/v1/models` 接口。
- 存放于本地文件中的 Magpie 网关密钥（插件仅记录文件路径）。
- AGY 使用的 `magpie-settings.json`。

进入 **Settings → Plugins → Antigravity · Magpie**，填写 `gatewayUrl` 并按需调整路径（`keyFile`、`settingsFile`、`agyBinary`、`pythonBinary`、`profileDir`、`appDataDir`）、超时与自动刷新间隔；留空的路径会直接展示并采用当前宿主平台的默认解析路径。可先点击 **测试连接** 在不改动 `adapter.json` 的前提下执行四步预检，确认通过后一键接管内置 Antigravity，并可随时通过二次确认还原备份命令、恢复默认内置 `agy acp` 或放弃托管以保留外部命令。插件同时提供 Command Center 快捷命令用于打开设置或立即刷新模型目录。

## 能力与数据访问

- 仅在用户主动应用时写入 `agents.providers.antigravity.command`，或在插件升级后自动更新自己托管的适配器路径；若检测到外部修改，不会擅自覆盖。
- 一键还原会恢复接管前备份的命令（或移除自定义覆盖回到默认 `agy acp`），并保留其他 `antigravity` 配置项与元数据生成配置。
- 后台目录刷新仅连接 `PASEO_HOME/paseo.pid` 与 `local-credential` 指向的本机 Paseo daemon，并校验 `serverId`。
- 会话提示词与工具结果按用户请求发送至配置的 Magpie 网关地址，插件不向其他远端地址发送数据。
- 网关密钥在请求时从 `keyFile` 读取，不会写入插件设置、`state.json`、源码或错误信息。
- 生成的 `adapter.json` 与 `state.json` 保存在 `plugin-data/agy-magpie/`，权限为 `0600`。

## 限制

- 卸载插件不会在退出清理时自动还原 `agents.providers.antigravity.command`（因为 daemon 重启与插件重载共用同一清理周期）；彻底卸载前请先在设置页执行一次一键还原。
- 模型可用性、配额与计费取决于所连接的 Magpie 网关。
- 当前在 Paseo 0.18.2 与现有 Antigravity CLI 上验证；后续 CLI 版本可能变更流式错误格式或心跳行为。

开发检查与手动部署步骤详见 README。
