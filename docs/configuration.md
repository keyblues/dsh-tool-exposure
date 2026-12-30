# 配置参考

[返回首页](../README.md) · [使用指南](usage.md)

## 配置位置

页面保存会通过 DSH 的配置编辑服务，把规则写入当前配置档案 `cordis.patch.yml` 中 ID 为 `tool-exposure` 的配置行。下面是首次安装的默认值。手工维护时，请编辑同一配置行。

```yaml
- id: tool-exposure
  name: dsh-tool-exposure
  config:
    discovery: true
    unlisted: open
    sources: {}
    roles: {}
```

| 字段 | 取值与用途 |
| --- | --- |
| `discovery` | `true` 读取全局共享和当前角色从预设继承的工具，按注册来源自动分组。`false` 只管理 `sources` 匹配的全局工具。 |
| `unlisted` | `open` 让未单独配置的角色看到所有受管工具。`closed` 对这些角色隐藏所有受管工具。 |
| `sources` | 自定义分组，键为组 ID，每项包含 `label` 和 `match`。 |
| `roles` | 按预设 ID 保存规则。每项可设置 `mode`、`groups` 和 `tools`。 |

早期配置如果定义了 `sources` 并省略 `discovery`，会按手工分组读取。要启用自动发现，打开「高级设置 → 按提供插件自动分组」并保存，或显式设置 `discovery: true`。

## 角色规则

1. 先应用角色的 `mode`。`open` 是「默认开放」，`allow` 是「白名单」。未单独配置的角色使用 `unlisted`。
2. 用 `groups` 中的 `"on"` 或 `"off"` 覆盖整组。自动分组和自定义分组都使用稳定的组 ID。
3. 用 `tools` 中的 `"on"` 或 `"off"` 覆盖单个工具。单个工具的设置优先于该工具的组设置。

关闭 MCP 组后，单个工具的放行只影响该工具，服务器说明保持隐藏。允许显示提示词时，宿主当轮准入条件仍可能移除说明。

自动发现开启时，规则覆盖角色继承的工具、官方 CUA 工具及 DSH 0.3 和 0.4 会话内按需加载的 MCP 工具。在根注册表层限制工具的预设（例如 DSH `0.3.0-rc.3` 起的 `chat` 模式）在页面中只展示该预设允许的候选工具。其他会话专属工具和 PTC 保留的 `run_code` 仍由 DSH 管理。

官方电脑操作的分组 ID 仍为 `@plugin/@deepseek-ai/dsh-cua-bundle`。DSH `0.4.1-alpha.1` 将 `cua` 或 `cua_run_code` 注册在启用了 `@deepseek-ai/dsh-tool-cua` 的预设中。两种工具都沿用这个组 ID，单项例外需匹配实际工具名。关闭电脑操作时，对应的系统提示词和内置 `computer-use` 技能也会隐藏。项目提供的同名技能不受影响。[检查预设的电脑操作配置](usage.md#电脑操作)

MCP 服务器可以出现在资源名单里，也可以提供说明（instructions）。关闭服务器组时，插件会隐藏它的工具、说明、按需加载目录和名单条目。组内工具被逐个全部关闭时也会隐藏说明。服务器名单只点名对该角色仍可见的资源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`），三者全部隐藏时整段名单删除。仅提供说明或资源的服务器也会形成零工具组，开关只管理其提示词。

下面的示例关闭 `standard` 角色中的 `archive` MCP 组（工具与提示词一并隐藏），仅放行该组的 `lookup` 工具。其他组按「默认开放」计算。

```yaml
- id: tool-exposure
  name: dsh-tool-exposure
  config:
    discovery: true
    unlisted: open
    sources: {}
    roles:
      standard:
        mode: open
        groups:
          "@mcp/archive": "off"
        tools:
          "mcp__archive__lookup": "on"
```

手工配置时，使用角色卡片上的 ID、实际的 MCP 服务器名和工具列表展开后显示的完整工具名。在 DSH `0.4.1-alpha.1` 中，`standard` 代表传统模式，默认的智能体模式使用 `ptc`。两者的规则相互独立。旧 `cordis` 规则会保留，只有宿主实际绑定了同名预设才会使用。[核对旧会话绑定的模式](usage.md#dsh-041-的会话模式)

## 分组规则

| 自动分组 ID | 归属 |
| --- | --- |
| `@official/core` | DSH 内置和预设提供的基础工具。这个开关只影响基础工具。 |
| `@plugin/@deepseek-ai/<包名>` | 每个官方扩展独立成组，例如 `@plugin/@deepseek-ai/dsh-cua-bundle`。 |
| `@mcp/<服务器名>` | 全局或预设内注册的 MCP 服务器。同一角色内，预设与连接器注册的同名服务器共用规则，工具重名时由 DSH 选择距离会话最近的注册。 |
| `@plugin/<插件包名>` | 第三方插件工具，例如 `@plugin/@vendor/notes`。 |
| `@unknown` | 缺少注册来源的工具。 |

旧版 `@official` 继续作为所有官方插件的默认值，包括之后启用的插件。优先级从高到低为单工具、插件组、旧版 `@official`、角色默认规则。页面的「跟随角色默认规则」会移除该角色的 `@official`，保留插件组和单工具设置。

终端操作和用户终端面板使用同一组 `@plugin/@deepseek-ai/dsh-experimental-terminal-bundle`。Codex 子代理使用 `@plugin/@deepseek-ai/dsh-subagent-codex`，内置子代理归入 DSH 基础工具。

如果使用过 1.4.0-beta.0，基础工具的旧模块开关会继续生效。重新操作整个基础工具组会统一设置当前组内的工具，清除对应的旧模块开关和单工具例外。

自动发现开启时，先确定官方插件和各个 MCP 服务器的归属。其余工具按 `sources` 的书写顺序匹配第一个自定义组，再按插件包名或未知来源归组。每个 MCP 服务器根据自身的组覆盖、角色默认规则和单工具设置计算可见性。关闭自动发现时不建立 MCP 零工具组，服务器提示词按角色 `mode` 兜底。`open` 保留宿主原文，`allow` 一并隐藏。

自定义分组可以写成如下映射，放在 `config.sources` 下。

```yaml
notes:
  label: 笔记工具
  match:
    - "notes_*"
    - "search_notes"
```

- 自定义组 ID 以小写字母开头，之后可以使用小写字母、数字和连字符，总长最多 32 个字符。
- `match` 接受数组或逗号分隔的字符串。`*` 匹配任意数量的字符，`?` 匹配一个字符，其他字符按字面值匹配。单项最多 256 个字符，每组总长最多 4096 个字符。
- 兜底组 `"*"` 宜放在最后。页面新建自定义组时会排在兜底组之前。
- 有效的匹配规则暂时找不到工具时，该组会从对应角色的列表和计数中隐藏，仍可在「高级设置 → 管理工具组」中编辑。工具再次匹配时会自动显示。组 ID 不合法或 `match` 为空时，页面仍会提示修正。

普通保存会保留当前预设清单之外的有效角色配置，页面不会因预设缺席而告警。恢复同一角色 ID 后，原规则继续生效。手工编辑后可用「重新扫描」载入，再通过「最终可见工具」核对结果。


页面保存会拒绝非法模式、错误的开关值和格式不正确的规则。手工 YAML 中的历史写法继续按兼容规则读取。角色 ID 格式不合法时，普通保存仍保留其规范化配置，请按诊断修改配置文件。确认[重置配置](usage.md#重置配置)会恢复首次安装的默认值，清除所有自定义组和角色规则。
