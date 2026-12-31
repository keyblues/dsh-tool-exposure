![工具暴露 · 按角色管理 DSH 工具可见性](docs/images/readme-cover.webp)

# 工具暴露 · dsh-tool-exposure

用同一个页面为智能体模式、传统模式和自定义角色分别设置可见工具。集中控制 DSH 基础工具，按官方扩展、第三方插件或 MCP 服务器分别调整，也可以为单个工具设置例外。隐藏一个 MCP 服务器时，它在系统提示词里的说明与服务器名单也一并消失，不再污染上下文。

[安装](#安装) · [快速上手](#快速上手) · [工具分组](#工具分组) · [文档](#文档)

## 安装

适用于使用官方 `dsh-base` 的 DSH。当前源码支持 [DSH `0.4.1-alpha.1`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.1-alpha.1) 和 [`0.4.0-rc.2`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.2)，保留 `0.4.0-rc.1`、`0.4.0-alpha.1`、`0.3.0-rc.1` 起的 0.3.x 和 `0.2.2-alpha.3` 起的 0.2.x 支持。插件最低要求 Node.js 24.9，上述 DSH 0.4 版本要求 `^24.22.3 || >=26.13.1`。

**使用 DSH `0.4.1-alpha.1` 时**，请先看[安装与升级步骤](docs/usage.md#升级到-dsh-04)。npm 已发布的 `1.6.2` 尚未包含新版会话模式和电脑操作适配，可从当前源码打包安装。新会话默认使用智能体模式（`ptc`），请重新扫描并核对该角色的规则。已有会话保留原配置快照。DSH 0.4 会跳过插件 1.5.x。

更新前请先等当前任务结束。若更新提示失败，安装输出却已显示 `Done`，请先检查插件列表中的版本与启用状态。宿主可能已回装旧版，但尚未启用。请保留现有配置，保存工作并重启对应的 DSH 后再核对。[查看本地安装、验证和回滚步骤](docs/redesign.md)

### 在 DSH 界面从 npm 安装（推荐）

1. 打开 DSH 左侧菜单中的「插件」。
2. 点击「添加插件」旁的下拉箭头，选择「安装第三方插件」。
3. 在弹窗中输入 `dsh-tool-exposure`，点击「安装」。[查看 npm 包](https://www.npmjs.com/package/dsh-tool-exposure)

### 用 DSH CLI 从 npm 安装

**Web profile**

```sh
dsh plugin --profile web add dsh-tool-exposure
```

**Desktop profile**

先启动一次桌面版以初始化 profile，完全退出应用后，用**桌面版自带的 `dsh`** 执行命令。[DSH 桌面版 CLI 文档](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/apps/desktop/README.zh.md#bundled-command-runtime)

```sh
dsh plugin --profile desktop add dsh-tool-exposure
```

可以从桌面端的「管理 dsh 命令…」注册内置 CLI，也可以直接调用安装目录下的 `resources/runtime/cli/bin/dsh`。Windows 使用同目录下的 `dsh.cmd`。

<details>
<summary>从 GitHub 仓库安装</summary>

在 DSH 的「安装第三方插件」弹窗中粘贴本仓库链接，点击「安装」。

```text
https://github.com/keyblues/dsh-tool-exposure
```

![在 DSH 的安装第三方插件弹窗里填写 GitHub 仓库链接](docs/images/install-from-github.png)

</details>

安装完成后重启对应的 DSH，从左侧菜单打开带眼睛图标的「工具暴露」。入口收纳在「更多」时，可以从那里打开或固定到侧栏。

## 快速上手

首次安装会自动读取当前角色和工具，各角色默认开放。

1. **选择角色。** 根据名称或预设 ID 找到要编辑的角色，例如「智能体模式」（旧版称「PTC 模式」，ID 为 `ptc`）。
2. **选默认规则。** 「默认开放」适合隐藏少量工具。「白名单」适合只开放选中的工具。
3. **调整组和工具。** 关闭某个 MCP 服务器组可隐藏它提供的全部工具和系统提示词里的说明；组内工具被逐个全部关闭时说明同样隐藏。展开组后，可以单独开启需要保留的工具。MCP 组名下方会单独显示提示词状态，关闭组后单独放行工具不会重新打开服务器说明。
4. **核对并保存。** 展开「最终可见工具」查看草稿结果。保存后用同一个角色新建会话，新会话会采用这套规则。

角色卸载或自定义组暂时匹配不到工具时，页面会自动隐藏这些条目，保留原有规则。角色或工具恢复后，重新打开页面或点击「重新扫描」即可继续使用原规则。需要逐项清理时，展开「高级设置」。[查看扫描与恢复说明](docs/usage.md#草稿和扫描)

想从头配置时，点击页面顶部的「重置配置」。**确认后立即清空所有自定义工具组、角色规则和未保存的修改**，新建会话恢复自动分组和默认开放，已有会话保持原规则。[查看重置说明](docs/usage.md#重置配置)

![工具暴露实拍，标准模式下关闭电脑操作，保留持久终端和 Codex 子智能体](docs/images/tool-exposure-groups.jpg)

## 工具分组

| 来源 | 页面中的分组方式 |
| --- | --- |
| DSH 基础工具 | 文件、搜索、命令行、内置子代理等集中在一组，展开后可逐个调整。 |
| 官方扩展 | 按启用的扩展分别控制。终端面板和终端操作工具共用终端插件开关，Codex 子代理与内置子代理分开控制。 |
| 会话搜索 | 启用官方扩展后，五个历史会话查询工具共用一个开关。系统提示词只列出本轮可用的查询工具。 |
| 官方电脑操作（CUA） | 自动发现时单独成组。智能体模式通常显示 `cua`，传统模式显示 `cua_run_code`。在 DSH `0.4.1-alpha.1` 中，只有实际提供电脑操作的预设才显示对应工具。隐藏工具时同步移除对应的系统提示词说明与内置 `computer-use` 技能。 |
| MCP 服务器 | 官方连接器和角色预设按服务器名分组。同一角色内的同名服务器共用开关，预设专属服务器只在对应角色显示。仅提供说明或资源的服务器也能单独控制提示词。 |
| 第三方插件 | 按注册工具的插件分组，优先展示插件名称和图标。 |
| 自定义组 | 在「高级设置 → 管理工具组」用工具名或通配符匹配。 |

升级后，旧版 `@official` 设置继续作为官方插件的默认规则。可以逐个调整插件，也可以点击「跟随角色默认规则」取消这条旧设置。单工具例外始终优先。

DSH 会把 MCP 服务器名单与每个服务器的 instructions 直接写进系统提示词，`tools.restrict()` 管不到它们。本插件为每个会话注册作用域内的系统提示词监听器，按同一套组策略裁剪这些段落：服务器隐藏时其说明与名单条目一起消失，资源工具全部隐藏时整段名单删除，无需变化时逐字节保留原文以稳定前缀缓存。

可以按工具名、说明、插件名或 MCP 服务器名搜索，再筛选「仅可见」或「仅隐藏」。筛选后，整组开关仍作用于该组的全部工具。

## 文档

- 查找工具、处理草稿与升级插件。[使用指南](docs/usage.md)
- 查看分组顺序、角色规则及 YAML 示例。[配置参考](docs/configuration.md)
- 查看架构决策、兼容性、测量数据和回滚方法。[1.3.0 设计与验证](docs/redesign.md)
- 了解[协作约定](docs/development.md#协作约定)、[本地检查](docs/development.md#运行检查)和[版本发布规则](docs/development.md#发布-npm-包)。

Tool Exposure manages which inherited tools each DeepSeek Harness agent preset can see, and hides the matching MCP server prompt text along with the tools. Saved policies apply to new sessions.

## 项目贡献者

- [keyblues](https://github.com/keyblues) 创建并维护本项目。
- OpenAI Codex（项目署名 **GPT-6.3 Astra**）根据用户反馈，检测并修复了 DSH `0.3.0-rc.2` 中「自动电脑操作」名称和图标缺失的问题，并补充了回归测试。修复收录于 `1.4.1`。

## 许可

[MIT](LICENSE)
