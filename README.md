# dsh-rea-lazy-tools

DeepSeek Harness 插件：把 REA MCP 的逆向工具定义从模型上下文中隐藏，改用一个按需调用的入口工具。

## 解决什么问题

REA MCP 一次注册数百个 `mcp__rea__*` 工具，完整的 JSON Schema 会全部进入模型上下文，占用大量 token。Claude 系的 `defer_loading` / tool-search 可以在模型侧延迟加载，但 `openai-completions` 这类自定义端点不支持；DeepSeek Harness 在这类端点上会把延迟标记剥掉，照常全量发送工具定义。

这个插件换一条路：把 REA 工具从 agent 可见作用域里移除，只保留一个轻量入口，由它转发调用。

## 工作方式

- 每个 agent 创建时，在它的作用域里 deny 全部 `mcp__rea__*` 工具。
- 注册一个入口工具 `rea_lazy`，提供三种操作：
  - `list`：列出所有可用 REA 工具的短名和一行描述，可用 `query` 按短名或描述过滤。
  - `schema`：返回指定工具的完整参数定义。
  - `call`：用短名和参数调用工具；入口复用原工具自己的 executor，不需要第二条 MCP 连接。
- 转发结果时复用原工具定义的 `render` 与 `projectContent`：文本按原样返回，图片等二进制内容照常投影成附件，模型读到的内容与直接调用 MCP 工具一致。

## 要求

- DeepSeek Harness 0.2.2-rc.1 或更新版本（实测 0.2.2-rc.5、0.3.0-rc.2 与 0.3.0-rc.4）。
- profile 中已配置 REA MCP 服务，工具名以 `mcp__rea__` 开头。
- 不依赖模型是否支持 tool search 或 `defer_loading`。

## DSH 0.3 的接口变更（v1.2.0）

DSH 0.3.0-rc.2 改了工具注册表的两处形态，v1.1.0 会因此在启动阶段直接抛错，并且拖垮必需插件：

- `ToolsService` 不再提供 `definitions()`，只读入口改为 `getAll(scope?)`。
- `ToolDefinition` 的文本投影从顶层 `render` 移到 `output.render`；`projectContent` 仍在顶层。
- `tools/change` 是 emit 事件，任一监听器抛错会被聚合成 `AggregateError`，让必需插件启动失败。因此本插件的监听器全部自行吞异常并记日志，绝不让枚举失败放大成启动失败。

v1.2.0 对新旧两套形态都做了探测，可以同时跑在 0.2.x 与 0.3.x 上。

另外，DSH 0.3 的 MCP 客户端内置了服务端级的 `toolLoading: on-demand`，由 `load_tools` 按需把工具加载进当前 agent。它和本插件的取舍不同：原生方案加载后 schema 常驻上下文，本插件则始终不进上下文、每次经 `rea_lazy` 间接调用。REA 这种工具量极大的服务仍然适合本插件，工具量小的服务直接用原生开关即可。

## 兼容性

- REA 7.2.0：288 个 MCP 工具，前缀与工具定义结构不变。7.2.0 对部分工具改了默认交付行为（如 `read_bytes`、`inspect_sqlite_database` 的 detail 预算与分页），入口工具原样透传结果，插件无需改动。
- REA 7.1.0：285 个 MCP 工具，协议 2025-06-18，前缀与工具定义结构不变。
- REA 7.0.0：274 个 MCP 工具，同样工作。
- 工具目录按前缀动态枚举，REA 升级新增工具不需要改插件。
- 升级 REA 后由 mcp-client 自动重连拉起新版本并重新同步工具（实测杀掉 REA 子进程即可热换版本，7.1.0 → 7.2.0 已验证）；插件自身代码变更需要重启 host 才加载。

## 安装

从 Releases 下载 `dsh-rea-lazy-tools-<版本>.zip`，解压到一个固定目录，然后在 DeepSeek Harness 的插件管理器里从该目录安装。也可以克隆本仓库，直接安装仓库目录。

安装后需要新开会话才生效：当前会话的工具定义在启动时已经固定。

## 用法

新会话中模型只看到 `rea_lazy`。典型流程是先 `list` 找到工具名，必要时用 `schema` 查看参数，再 `call`：

```json
{"action": "list", "query": "ghidra"}
{"action": "schema", "tool_name": "analyze_function"}
{"action": "call", "tool_name": "binary_session", "arguments": {}}
```

`tool_name` 是不带 `mcp__rea__` 前缀的短名。

## 已知限制

- 插件在 profile 范围内生效，会影响该 profile 下的所有会话；禁用插件即可恢复。
- 被隐藏的 REA 工具不能按原名直接调用，必须经过 `rea_lazy`。
- `call` 的参数必须与原工具的参数定义一致，调用前先用 `schema` 确认。
- 模型看到的文本走原工具的 `render`，结果里的 `structuredContent` 不再重复发送；需要完整结构化数据时用 REA 自己的 evidence 导出或查看命令。
- 安装后必须新开会话，当前会话不会自动刷新工具列表。

## 许可

MIT
