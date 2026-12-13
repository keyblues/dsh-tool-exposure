# 开发指南

[返回首页](../README.md) · [配置参考](configuration.md)

## 在本地调试

使用 Node.js 24.9 或更高版本和兼容的 DSH。该项目以原生 JavaScript 加载，宿主提供 `@deepseek-ai/dsh-tools` 和 `@deepseek-ai/dsh-scope`。

在开发用 DSH 环境的第三方插件安装入口输入仓库的本地目录绝对路径，或在启用了插件管理工具的会话里调用 `plugin_manager`，将 `action` 设为 `install_bundle`，`target` 设为该绝对路径。DSH 会以本地链接方式安装。变更宿主模块、工具服务或组合配置后重启 DSH。客户端变更可刷新页面测试。

| 文件 | 职责 |
| --- | --- |
| [cordis.patch.yml](../cordis.patch.yml) | 加载来源记录服务和工具暴露策略。组合包使用继承官方实现的工具服务承接注册。 |
| [registry.js](../registry.js)、[providers.js](../providers.js) | 记录 Cordis Loader 注册上下文，读取全局和预设的继承目录，识别官方、插件与全局 MCP 来源。 |
| [index.js](../index.js) | 生成角色工具清单，通过 DSH 的 `tools.restrict()` 应用可见性规则，注册作用域 `system-prompt/assemble` 监听器裁剪 MCP 提示词，并提供读写配置与诊断路由。 |
| [client.js](../client.js) | 在 `sidebar.panellist` 和 `main` 注册入口与页面，管理草稿、筛选、保存和重新扫描。 |
| [icon.svg](../icon.svg)、[locale](../locale/) | 插件主图标及 DSH 读取的中英文名称与说明。 |

DSH 0.2 在 `resolve()` 生成工具集前应用策略。DSH 0.3 在 `ToolStep.capture()` 调用 `getAll(agent)` 时应用策略，保留宿主的 `registrations` 接口及原生、PTC 根注册表。插件分别跟踪 `register()` 和 `include()` 提供的工具。目录展示可配置的工具，实际准入仍由宿主逐轮决定。

读取预设目录时，宿主挂载临时作用域并在读取后释放。创建会话或子代理时，把策略快照保存在当前配置档案的 `dsh-tool-exposure/session-policies/`。恢复会话时按会话 ID 和创建时间读取同一份快照。切换角色、变更预设或注册新工具后，宿主按当前绑定的角色和会话快照重新计算可见性。未绑定预设时，立即使用未列出角色的规则。停用插件会解除已加载会话的限制，重新启用或配置热重载时会恢复已有快照，并重试尚未完成的读取或写入。

会话创建时通过 `agent.ctx` 注册作用域监听器，处理该会话及其子代理的系统提示词组装事件。资源名单 `mcp-resource-servers` 依据服务器组规则和当轮可用的共享资源工具裁剪。全局注册的服务器说明 `mcp:<server>` 还会核对该服务器当轮可用的专用工具。预设提供同名说明时，以该段实际的注册作用域为准。`/reset` 同时解除工具限制和监听器，并记录会话的解除状态。

保存通过配置版本校验串行写入，同时编辑时较早读取的版本会收到冲突提示。

## 运行检查

```sh
npm install
npm test
npm pack --dry-run
```

`npm test` 检查宿主策略、静态约定、客户端交互、真实注册服务和系统提示词组装。`dsh headless` 用例捕获发给模拟模型的请求，验证默认开放、白名单关闭，以及新进程用另一份配置恢复原会话。Windows 可复用默认位置安装的 DSH 桌面版。可用 `DSH_NODE_EXECUTABLE` 指定桌面程序，并用 `DSH_TEST_INSTALL_DIR` 指定受测的 DSH 包目录。能找到 DSH CLI 时，集成检查还会启动独立配置档案，验证实际注册和保存过程。缺少对应运行依赖的检查会输出 `SKIP`。

使用下面的命令启动独立 DSH Web 预览。终端会输出本机访问地址和 `stopFile` 路径。预览默认运行 30 分钟，可用 `DSH_PREVIEW_MINUTES` 在 1 到 120 分钟内设置时长，或创建 `stopFile` 提前结束。

```sh
node test/visual-server.mjs
```

README 的功能截图使用独立配置中的示例角色、插件和 MCP 服务器。更新截图时可在预览中复现。

## 发布 npm 包

更新 `package.json` 的版本并推送后，等对应提交的 Actions 检查通过，再在 GitHub 发布 Release。标签使用 `v` 加完整版本号，例如 `v1.0.2`。

CI 在 DSH `0.2.2-rc.5` 和 `0.3.0-rc.1` 的独立 profile 中验证全新安装和保留规则升级，分别从 `1.0.2`、`1.2.0` 升级。0.3 集成测试还在临时宿主中加载官方桌面认证模块，用随机测试凭据验证保存、回读和清理。发布 Release 时，Actions 等两组验证通过，再通过 npm Trusted Publishing 发布 0.3 任务验证过的 `.tgz`。稳定版使用 `latest`，预发行版使用 `next`。

该包通过 `keyblues/dsh-tool-exposure` 仓库中的 `publish-npm.yml` 使用 Trusted Publishing。[npm 配置说明](https://docs.npmjs.com/trusted-publishers/)

## 本机诊断

路由前缀为 `/plugins/dsh-tool-exposure`。从已登录的 DSH 界面访问，附上 `x-dsh-tool-exposure-plugin: 1` 请求头。宿主使用 DSH 的连接服务校验请求来源和身份。保存、解除限制和强制重算要求 DSH 界面的会话凭据。

| 方法与端点 | 用途 |
| --- | --- |
| `GET /ping` | 确认当前宿主插件已挂载，以及是否可编辑配置。 |
| `GET /inventory` | 获取角色、全局工具、各角色完整的继承工具清单、MCP 服务器（含零工具服务器）、插件元数据和配置版本。 |
| `GET /effective?role=standard` | 查看指定角色在已保存策略下的可见和隐藏工具，以及每个 MCP 服务器的提示词可见性。 |
| `GET /debug/agents` | 查看已加载 Agent 的预设、当前限制、提示词过滤器状态和启动状态。 |
| `POST /save` | 校验并提交草稿。版本冲突返回 `409`，JSON 请求体上限为 256 KiB。 |
| `POST /reset` | 解除本插件对当前已加载会话和子代理的限制（含提示词裁剪）。 |
| `POST /debug/apply` | 为当前已加载会话和子代理重算策略，逐个返回结果和失败原因。 |
