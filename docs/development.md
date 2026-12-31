# 开发指南

[返回首页](../README.md) · [配置参考](configuration.md)

## 协作约定

在源码仓库中先读根目录的 `AGENTS.md`。一个分支只处理一个主题，提交前检查 `git status -sb` 和 `git diff --check`。保留已有工作，不夹带无关格式化、调试输出、配置档案或打包产物。

| 对象 | 约定 | 示例 |
| --- | --- | --- |
| 工作分支 | 从约定基线创建 `codex/<topic>`，主题用小写英文和连字符，宿主版本可保留小数点 | `codex/role-visibility`、`codex/dsh-0.4` |
| 提交与 PR 标题 | `type(scope): 摘要`，可省略作用域。破坏性变更在冒号前加 `!`，正文说明迁移方法 | `fix(mcp): 修复切换角色后的提示词残留`、`docs: 补充升级步骤` |
| 插件包 | `package.json` 中的 `dsh-tool-exposure` 是唯一 npm 包名，插件版本独立于 DSH 宿主版本 | `dsh-tool-exposure@1.6.0-alpha.0` |
| 测试与代码 | 沿用两空格缩进、原生 JS 和单引号。复现缺陷后在对应层补回归用例 | 策略用 `test/host-policy.mjs`，页面用 `test/client-smoke.mjs` |

提交与 PR 的类型使用 `feat`、`fix`、`docs`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`style` 或 `revert`。作用域用小写字母、数字、点和连字符。摘要写清行为变化。PR 按模板说明影响、升级方式、实际测试结果和跳过项。分支与提交命名由评审核对，CI 自动检查 PR 标题。

调整宿主支持范围时，让 `engines.dsh` 与 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-scope` 两项 peer 范围保持一致。同步更新 CI 矩阵和安装说明。界面调整同步中英文文案。改变用户操作或配置语义时，更新[使用指南](usage.md)或[配置参考](configuration.md)。

## 在本地调试

使用 Node.js 24.9 或更高版本和兼容的 DSH。该项目以原生 JavaScript 加载，宿主提供 `@deepseek-ai/dsh-tools` 和 `@deepseek-ai/dsh-scope`。

在开发用 DSH 环境的第三方插件安装入口输入仓库的本地目录绝对路径，或在启用了插件管理工具的会话里调用 `plugin_manager`，将 `action` 设为 `install_bundle`，`target` 设为该绝对路径。DSH 会以本地链接方式安装。变更宿主模块、工具服务或组合配置后重启 DSH。客户端变更可刷新页面测试。

| 文件 | 职责 |
| --- | --- |
| [cordis.patch.yml](../cordis.patch.yml) | 加载来源记录服务和工具暴露策略。组合包使用继承官方实现的工具服务承接注册。 |
| [registry.js](../registry.js)、[providers.js](../providers.js) | 记录 Cordis Loader 注册上下文，区分全局、预设和会话内按需加载的 MCP 注册。 |
| [index.js](../index.js)、[services.js](../host/services.js) | Cordis 入口和宿主服务访问。 |
| [policy.js](../policy.js) | 页面和宿主共用的通配符、来源归属、规则优先级与 MCP 提示词决策。 |
| [catalog.js](../host/catalog.js) | 扫描宿主与各预设，构建清单、诊断和指定角色的生效结果。 |
| [config.js](../host/config.js)、[http.js](../host/http.js) | 兼容读取、提交校验、配置版本、鉴权与 Web 路由生命周期。 |
| [agents.js](../host/agents.js)、[session-policy.js](../session-policy.js) | 按会话恢复规则，安装和释放限制，持久化会话快照和解除状态。 |
| [prompts.js](../host/prompts.js) | 记录组装时的提示词来源，结合当轮准入工具裁剪 MCP 说明与名单。 |
| [client.js](../client.js) | 在 `sidebar.panellist` 和 `main` 注册入口与页面，管理草稿、筛选、保存和重新扫描。 |
| [icon.svg](../icon.svg)、[locale](../locale/) | 插件主图标及 DSH 读取的中英文名称与说明。 |

DSH 0.2 在 `resolve()` 生成工具集前应用策略。DSH 0.3 和 0.4 在 `ToolStep.capture()` 调用 `getAll(agent)` 时应用策略，保留宿主的 `registrations` 接口及原生、PTC 根注册表。插件分别跟踪 `register()` 和 `include()` 提供的工具。

DSH 0.4 将单项注册查询从 `registered()` 改为公开的 `getRegistration()`。插件按宿主原型选择要覆盖的方法。因为 `restrict()` 只限制继承工具，会话内的 CUA 和按需 MCP 还须在列表和单项查询中同步过滤。测试时要区分 PTC 的两个入口。允许的绑定能通过 `getRegistration()` 读取，但模型只能直接调用 `run_code`。隐藏的工具也不能出现在 `tools:sdk` 中。

宿主在插件管理器就绪或发出 `plugin-manager/changed` 后读取已启用的官方扩展声明。用注册行 ID 与模块名共同定位组合包，缓存结果并在归属变化时刷新目录。没有插件管理器时按实际注册包名和已知模块映射归组。

DSH `0.4.1-alpha.1` 提供 `cuaTools` 时，`@deepseek-ai/dsh-tool-cua` 在预设上注册继承工具。读取全局 CUA 提供方时传入当前作用域，避免把仅供未绑定 Agent 使用的默认工具带进预设。预设显式提供同一份官方定义时才沿用对应的全局手工规则。清单中的 `presetOnly` 标记帮助页面在切换发现模式时排除预设或会话专属项。旧宿主在 `agent/created` 时注册会话工具，临时预览没有该事件，仍通过 `computerUse` 和平台配置推断名称。实际会话按官方定义核对当轮声明、PTC 绑定及执行宿主的 `origin` 链。

读取预设目录时，宿主挂载临时作用域并在读取后释放。创建会话或子代理时，把策略快照保存在当前配置档案的 `dsh-tool-exposure/session-policies/`。恢复会话时按会话 ID 和创建时间读取同一份快照。切换角色、变更预设或注册新工具后，宿主按当前绑定的角色和会话快照重新计算可见性。未绑定预设时，立即使用未列出角色的规则。停用插件会解除已加载会话的限制，重新启用或配置热重载时会恢复已有快照，并重试尚未完成的读取或写入。

预设预览读取提供方的完整候选清单，再按预设当前的根注册表筛选。运行时按会话读取动态提供方的实际条目，确保同名工具回退时使用正确的插件规则。直接查询注册表的单项或列表时也会刷新策略。已捕获的当轮工具集保持不变。会话限制覆盖所有继承候选，宿主根注册表仍决定每一轮的最终准入。

会话创建时通过 `agent.ctx` 注册作用域监听器。资源名单 `mcp-resource-servers` 依据服务器组规则和当轮可用的共享资源工具裁剪。服务器说明 `mcp:<server>` 核对同一注册作用域的工具。共享工具说明按本轮声明和 PTC 绑定生成。DSH 0.3 和 0.4 增量更新时，隐藏段落标记为 `retire`，由宿主判断它是否曾经生效并处理撤销。`/reset` 同时解除工具限制和监听器，并记录会话的解除状态。

页面提交时携带配置版本。宿主在配置编辑器的写锁内校验，冲突返回 409，重复提交相同结果视为成功。旧版无版本请求仍兼容，没有并发冲突保护。页面请求清单时带 `x-dsh-tool-exposure-catalog: refs-v1`，角色工具中的整数是 `globalTools` 下标，缺少对应角色键表示目录与全局相同，空数组表示该角色目录为空。未带该头时仍返回完整清单。清单按需附带 `installedPluginGroups`（已引用且仍安装在本机的插件组）和 `disabledMcpServers`（显式停用的 MCP 服务器），仅用于阻止页面误清理规则，不影响运行时归属或准入。

页面打开时会按宿主能力合并订阅 `plugin-manager/changed`、`settings/document-updated`（仅 `agent-preset-registry`、`ui-settings`、`mcp-manager`）和 `connection/reset`，并在具备 `remote.mcpManager` 且 `remoteAccess` 授权 `mcpManager/watch` 时监听 MCP 状态流（仅用状态变化触发重新读取 `/inventory`，不直接使用流内数据；忽略重连重试噪音）。缺少这些服务或只读客户端仍可通过窗口聚焦或手动「重新扫描」刷新。

## 运行检查

在源码仓库执行 `npm run check` 即可离线核对包信息、版本规则、生成代码和静态约定，无需安装 DSH。新增发布文件先加入 Git 索引，再运行 `npm run check:pack`。它会对照 `package.json` 的 `files` 和 Git 跟踪的文件，找出漏打包或误打包的文件。`codex/**` 分支推送运行这两组快速检查。PR、`main` 推送和发布 Release 还运行宿主矩阵。

```sh
npm install --no-package-lock
npm run build
npm test
npm run check:pack
```

DSH 0.3 和 0.4 的清单将官方加载器目录中可识别的工具名放在加载器行的 `deferredTools` 字段中。页面用它显示按需开关、保留单项规则。运行时只将已注册工具交给宿主限制接口。目录解析依赖官方加载器输出的项目格式，升级宿主时需要检查带描述、需规范化和超长的原始工具名。

客户端由 DSH 以单个脚本直接加载。编辑 `policy.js` 后运行 `npm run build`，它仅替换 `client.js` 内两条生成标记之间的内容。请将两份文件一起提交，确保 Git 直接安装可用。构建无需下载依赖。测试和常规打包会拒绝未同步的脚本。

`npm test` 检查宿主策略、静态约定、客户端交互、真实注册服务和系统提示词组装。`dsh headless` 用例捕获发给模拟模型的请求，验证默认开放、白名单关闭，以及新进程用另一份配置恢复原会话。DSH 0.3 和 0.4 还通过官方 MCP 管理器和自定义预设运行两种相反的组策略，核对实际请求中的工具、说明与资源名单。Windows 可复用默认位置安装的 DSH 桌面版。可用 `DSH_NODE_EXECUTABLE` 指定桌面程序，并用 `DSH_TEST_INSTALL_DIR` 指定受测的 DSH 包目录。能找到 DSH CLI 时，集成检查还会启动独立配置档案，验证实际注册和保存过程。未指定宿主目录时，缺少运行依赖的检查会输出 `SKIP`。设置了 `DSH_TEST_INSTALL_DIR` 时，缺少必需的 CLI、工具或提示词模块会使测试失败。完整命令见[设计与验证](redesign.md)。

### 验证 0.4 安装与跨版本升级

`engines.dsh` 和两项 DSH peer 的 0.4 范围均为 `>=0.4.0-alpha.1 <0.4.1-0 || >=0.4.1-alpha.1 <0.5.0-0`。DSH 的 `evaluatePluginCompatibility` 允许预发布版本，npm 默认的 semver 匹配还要求显式包含相同主、次、补丁版本的预发布比较项。集成测试同时核对宿主准入、两个 peer 范围和上下边界。

`0.4.1-alpha.1` 的 `agentPresets.list()` 仍包含选择器隐藏的预设。只从 `remoteExportList()` 补充默认项、`unavailable` 和 `legacyIds`，避免把旧别名当成新角色。宿主按预设注册表是否提供 `config.legacyEnabled` 向清单写入 `agentMode`，即使没有传统预设也能识别新版文案。目录预览用临时作用域，真实会话通过 `agentPresets.select()` 切换。策略使用 `composedPreset()` 返回的当前 ID。headless 默认只声明 `run_code`，测试同时核对 SDK 绑定、显式原生入口、预设电脑操作和恢复会话。

0.4 测试档案启用官方会话搜索扩展。核对原生声明与 PTC 绑定时，同时检查独立的 `tool:session-query` 说明。RC.1 的 CUA 技能目录在捕获工具快照前生成。每次查询内置技能时刷新一次角色策略，再核对当前原生根注册表或 PTC 入口和绑定。手工分组未覆盖会话工具时也会检查宿主是否仍提供 CUA。刷新失败时沿用上次生效的策略，缺少可用策略或根注册表读取失败时隐藏内置技能。实际工具查询仍须通过当轮策略检查。组装系统提示词时再按当轮快照核对 `computer-use:dsh-cua`。

以下 PowerShell 示例使用 Node.js 24.22.3 和 pnpm 12.16.1。在项目根目录运行，两个宿主分别安装在临时目录内。测试只使用临时配置档案和本机模拟模型。0.4 用例还会直接挂载原生和 PTC 注册表，检查实际请求中的工具、SDK 及 MCP 说明。

```powershell
$sandbox = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("dsh-check-" + [guid]::NewGuid()))
$env:DSH_TEST_INSTALL_DIR = Join-Path $sandbox.FullName 'current'
$env:DSH_UPGRADE_FROM_DIR = Join-Path $sandbox.FullName 'previous'
npm install --prefix $env:DSH_TEST_INSTALL_DIR --no-save --no-package-lock --ignore-scripts @deepseek-ai/dsh@0.4.1-alpha.1 @deepseek-ai/dsh-host-authentication-desktop@0.4.1-alpha.1
npm install --prefix $env:DSH_UPGRADE_FROM_DIR --no-save --no-package-lock --ignore-scripts @deepseek-ai/dsh@0.4.0-rc.2
npm test
npm run check:pack
npm pack --pack-destination $sandbox.FullName
node test/package-smoke.mjs (Get-ChildItem $sandbox.FullName -Filter '*.tgz').FullName
```

0.4 的归档测试先全新安装，再在旧宿主上保存角色规则。用目标宿主打开同一档案，热安装候选包并重启，核对配置版本、隐藏工具和提示词可见性。宿主升级可能改变内置工具，允许列表按新宿主实际提供的工具核对。未指定 `DSH_UPGRADE_FROM_DIR` 时只测全新安装和同版本热重装。

| 目标 DSH | 旧 DSH | 已发布插件 | 额外核对项 |
| --- | --- | --- | --- |
| `0.4.1-alpha.1` | `0.4.0-rc.2` | `1.6.2` | `ptc` 成为默认角色后沿用白名单，旧 `cordis` 配置独立保留。 |
| `0.4.0-rc.2` | `0.4.0-rc.1` | `1.6.2` | 保留 `standard` 默认角色以及 `ptc` 和 `cordis` 各自的规则。 |
| `0.4.0-rc.1`、`0.4.0-alpha.1` | `0.3.0-rc.5` | `1.5.3` | 保留暂时缺席的角色、空匹配组和 MCP 规则。 |

复测其他版本时，按上表调整两条安装命令中的宿主版本。仅 `0.4.0-alpha.1` 需要在目标宿主的安装命令中加入 `@deepseek-ai/cordis-plugin-timer@1.3.2-alpha.3`。该宿主的热重载服务依赖 `timer`，而计时器包 `1.3.2-alpha.4` 将服务改名为 `std:timer`，导致插件管理器返回 `restart-required` 和 `no-hmr`。

### Web 预览

使用下面的命令启动独立 DSH Web 预览。终端会输出本机访问地址和 `stopFile` 路径。预览默认运行 30 分钟，可用 `DSH_PREVIEW_MINUTES` 在 1 到 120 分钟内设置时长，或创建 `stopFile` 提前结束。

```sh
node test/visual-server.mjs
```

README 的功能截图使用独立配置中的示例角色、插件和 MCP 服务器。更新截图时可在预览中复现。

## 发布 npm 包

**Git 标签和 GitHub Release 标题都只写 `v` 加完整插件版本。** 名称逐字相同，不能加包名、DSH 版本、空格或更新摘要。比如 `dsh-tool-exposure v1.5.3` 和 `v1.5.3 · 兼容性修复` 都应写成 `v1.5.3`。

| `package.json` 版本 | 标签与标题 | GitHub 预发布 | npm 渠道 |
| --- | --- | --- | --- |
| `1.5.3` | `v1.5.3` | 不勾选 | `latest` |
| `1.6.0-alpha.0` | `v1.6.0-alpha.0` | 勾选 | `next` |

1. **定版。** 修复递增补丁号，向后兼容的功能递增次版本，破坏性变更递增主版本。正式版格式为 `X.Y.Z`。预发布可追加 `-alpha.N`、`-beta.N` 或 `-rc.N`。数字不得有多余的前导零。普通提交无需改版本。
2. **写正文。** 将源码仓库的 `.github/RELEASE_TEMPLATE.md` 复制到仓库外。填写「变更内容」「兼容与升级」「验证结果」，保留三个二级标题。执行 `npm run release:check -- ../release-notes.md` 检查正文并预览标题、预发布标记和渠道。此命令只读本地文件。
3. **核对候选包。** 运行 `npm test` 和 `npm run check:pack`。确认目标提交通过完整宿主矩阵，版本未发布。经授权后在该提交创建并推送同名标签，禁止移动已发布标签。
4. **发布。** 在 GitHub 选择已核对的标签，照预览填写标题和预发布标记，粘贴正文。先保存草稿并复核，再发布。发布后检查 Actions 结果及 npm 渠道。

工作流在收到 `release.published` 事件后校验标签、标题、预发布标记和正文。校验失败会阻止本次 npm 发布。GitHub 网页仍能保存不规范的标题，手动编辑已发布的 Release 也不会触发发布。历史正文无需套用新模板。

CI 在 DSH `0.2.2-rc.5`、`0.3.0-rc.1` 至 `0.3.0-rc.5`、`0.4.0-alpha.1`、`0.4.0-rc.1`、`0.4.0-rc.2` 和 `0.4.1-alpha.1` 的独立 profile 中验证全新安装和保留规则升级。升级起点见 [CI 矩阵](../.github/workflows/publish-npm.yml)和 [package-smoke.mjs](../test/package-smoke.mjs)。测试让运行中的插件管理器移除旧版，用宿主选择 `standard` 角色，再安装并启用候选归档。先验证热启用结果与规则，再重启宿主核对持久化状态。0.3 和 0.4 集成测试还加载官方桌面认证模块，用随机测试凭据验证保存、回读和清理。

Cordis 卸载工具服务时，普通查询已无法获取服务，但旧服务仍可能等待会话等依赖释放。此时直接构造 ToolsService 子类会报 `service "tools" has been registered`。Cordis `4.3.1-alpha.2` 移除了 `get(name, false)` 的非严格查询语义。注册入口从当前隔离范围内的服务注册表读取旧实现，旧版 Cordis 仍通过非严格查询取得原服务。只有旧实现是宿主的 `ToolsService` 时才等待其所有者完成卸载。回归测试在另一个隔离范围保留可用的同名服务，确认热启用只等待当前范围内的旧服务。排查升级时应分别核对 pnpm 安装结果和插件管理器的 `enable` 结果。

发布 Release 时，Actions 等全部矩阵验证通过，再通过 npm Trusted Publishing 发布 `0.3.0-rc.4` 任务验证过的 `.tgz`。稳定版使用 `latest`，预发行版使用 `next`。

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
| `POST /reset-config` | 请求体须携带清单中的 `configVersion`。在同一写锁内恢复本插件的安装默认值，清空所有自定义组和角色规则，版本冲突返回 `409`。仅影响新建会话。 |
| `POST /reset` | 解除本插件对当前已加载会话和子代理的限制（含提示词裁剪）。 |
| `POST /debug/apply` | 为当前已加载会话和子代理重算策略，逐个返回结果和失败原因。 |
