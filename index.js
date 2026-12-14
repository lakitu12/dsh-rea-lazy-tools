/**
 * dsh-rea-lazy-tools — 按需加载 REA MCP 工具。
 *
 * REA 一次注册数百个 mcp__rea__* 工具（7.1.0 实测 285 个），完整 JSON Schema 全部进模型上下文。
 * 本插件在每个 agent 作用域里把这类工具 restrict 掉，只留一个轻量入口工具；
 * 入口工具提供 list / schema / call 三种操作，从全局作用域取回被隐藏工具的定义
 * 并复用它的 executor，因此不需要第二条 MCP 连接，也不依赖 Anthropic 的
 * defer_loading / tool-search 能力。
 *
 * 不 import @deepseek-ai/dsh-tools：本地 bundle 的模块解析找不到 DSH 内置包，
 * 直接按 dsh-tools 的 defineTool 编译结果手写 registry-ready definition。
 *
 * 兼容性（DSH 0.3.0-rc.2 起）：
 * - ToolRegistry 的只读接口是 getAll(scope?)，ToolsService 不再有 definitions()；
 *   两种都探测，老版本仍可跑。
 * - ToolDefinition 的文本投影从顶层 render 移到 output.render；
 *   projectContent 仍在顶层。这里对所有入口做形态探测。
 * - tools/change 是 emit 事件，任一监听器抛错会被聚合成 AggregateError，
 *   连带让必需插件启动失败（0.3.0 上曾因此整机起不来）。
 *   所以本插件的所有监听器都必须自己吞掉异常，只记日志。
 */
export const inject = ['tools']

const PREFIX = 'mcp__rea__'
const META_TOOL = 'rea_lazy'

/**
 * 读当前可见的工具定义。
 * @param tools - ctx.tools
 * @param onError - 读取失败时的告警回调；失败返回空集，绝不向上抛。
 */
function allDefinitions(tools, onError) {
  try {
    if (typeof tools?.getAll === 'function') return tools.getAll()
    if (typeof tools?.definitions === 'function') return tools.definitions()
    return []
  } catch (error) {
    onError?.(error)
    return []
  }
}

/** 取工具定义的模型文本投影，兼容 render 在顶层（0.2.x）与 output.render（0.3.x）两种形态。 */
function renderOf(definition) {
  const nested = definition?.output?.render
  if (typeof nested === 'function') return nested
  const legacy = definition?.render
  return typeof legacy === 'function' ? legacy : undefined
}

/** 缓存短名、描述首行、完整定义，供 list / schema / call 使用。 */
function reaEntries(tools, onError) {
  return allDefinitions(tools, onError)
    .filter((def) => typeof def?.name === 'string' && def.name.startsWith(PREFIX))
    .map((def) => ({
      full: def.name,
      short: def.name.slice(PREFIX.length),
      description: String(def.description || '').split('\n')[0].slice(0, 200),
      def,
    }))
    .sort((left, right) => left.short.localeCompare(right.short))
}

function sameNames(a, b) {
  return a.length === b.length && a.every((name, i) => name === b[i])
}

export function apply(ctx) {
  const tools = ctx.tools

  const warn = (message, error) => {
    ctx.logger?.warn?.(`dsh-rea-lazy-tools: ${message}: ${error?.message || error}`)
  }

  const entries = () => reaEntries(tools, (error) => warn('tool enumeration failed', error))
  const findEntry = (short) => entries().find((entry) => entry.short === short)

  const catalog = (query) => {
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    const list = entries().filter((entry) => needle === ''
      || entry.short.toLowerCase().includes(needle)
      || entry.description.toLowerCase().includes(needle))
    if (list.length === 0) return `No REA tool matches "${query}". Call action=list without query to see everything.`
    return list.map((entry) => `${entry.short}: ${entry.description}`).join('\n')
  }

  // 入口工具注册在插件（全局）作用域，因此所有 agent 都能看到它。
  ctx.tools.register({
    name: META_TOOL,
    description:
      '按需访问 REA 逆向工具集（数百个 mcp__rea__* 工具已从上下文隐藏）。'
      + 'action=list 列出所有可用 REA 工具的短名与简述（可选 query 过滤）；'
      + 'action=schema 返回指定工具的完整参数定义；'
      + 'action=call 用短名与参数调用工具。'
      + '不要直接调用 mcp__rea__* 前缀的工具——它们对当前会话不可见，只会报未找到。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'schema', 'call'],
          description: 'list=列出工具目录；schema=查看工具参数；call=调用工具',
        },
        tool_name: {
          type: 'string',
          description: 'REA 工具短名（不含 mcp__rea__ 前缀）；action=schema/call 时必填',
        },
        query: {
          type: 'string',
          description: 'action=list 时可选的过滤词，按短名或描述子串匹配',
        },
        arguments: {
          type: 'object',
          description: '传给 REA 工具的参数对象；action=call 时使用',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      // 复用原工具的 render：模型看到的文本与直接调用 MCP 工具完全一致，
      // 不会把 content/structuredContent 再包一层 JSON 转义。
      render(args, value) {
        const entry = args?.action === 'call' ? findEntry(args.tool_name) : undefined
        const render = renderOf(entry?.def)
        if (render !== undefined) return render(args.arguments ?? {}, value)
        return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
      },
    },
    // 图片等二进制内容由原工具定义投影成持久附件；exec 原样传给它的 execute，
    // 所以 WeakMap 里记录的执行上下文与这里的投影查找仍是同一个对象。
    // 0.3.0 起 projectContent 是 ToolDefinition 的顶层字段，放进 output 会被忽略。
    projectContent(exec, result) {
      const args = exec?.arguments
      if (args?.action !== 'call' || typeof args.tool_name !== 'string') return undefined
      const entry = findEntry(args.tool_name)
      return typeof entry?.def.projectContent === 'function'
        ? entry.def.projectContent(exec, result)
        : undefined
    },
    execute(args, exec) {
      const action = args?.action
      if (action === 'list') return catalog(args?.query)

      if (action !== 'schema' && action !== 'call') {
        throw new Error(`Unknown action: ${action}. Use list / schema / call.`)
      }
      const short = args?.tool_name
      if (typeof short !== 'string' || short.length === 0) {
        throw new Error('tool_name is required for schema/call. Use action=list to find one.')
      }
      const entry = findEntry(short)
      if (entry === undefined) {
        throw new Error(`Unknown REA tool: ${short}. Use action=list to see available tools.`)
      }
      if (action === 'schema') {
        return { name: short, description: entry.def.description, parameters: entry.def.parameters }
      }
      return entry.def.execute(args.arguments || {}, exec)
    },
  })

  // agent -> { dispose }，restriction 注册在 agent.ctx 作用域。
  const agents = new Map()
  let denied = []

  function restrictFor(agent) {
    try {
      let rec = agents.get(agent)
      if (rec === undefined) return
      rec.dispose?.()
      rec.dispose = undefined
      if (denied.length === 0) return
      rec.dispose = agent.ctx.tools.restrict({ deny: denied })
    } catch (error) {
      // 名字尚未注册或作用域不匹配时不要静默吞掉——记在日志里便于诊断。
      warn('restrict failed', error)
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    try {
      if (agents.has(agent)) return
      agents.set(agent, { dispose: undefined })
      const names = entries().map((e) => e.full).sort()
      if (!sameNames(names, denied)) denied = names
      restrictFor(agent)
    } catch (error) {
      warn('agent/created hook failed', error)
    }
  })

  // 统一在插件作用域收 disposed：agent 作用域的监听器会在销毁时先被 unwind，
  // 收不到自己那次 disposed，导致 Map 一直持有已经消失的 agent。
  ctx.on('agent/disposed', ({ agent }) => {
    try {
      agents.get(agent)?.dispose?.()
    } catch (error) {
      warn('restriction dispose failed', error)
    } finally {
      agents.delete(agent)
    }
  })

  // MCP 工具集可能在 agent 之后才注册 complete；名字变化时重建各 agent 的 restriction。
  // restrict 自身会触发 tools/change，但名字集合不变时直接返回，不会循环。
  ctx.on('tools/change', () => {
    try {
      const names = entries().map((e) => e.full).sort()
      if (sameNames(names, denied)) return
      denied = names
      for (const agent of agents.keys()) restrictFor(agent)
    } catch (error) {
      warn('tools/change hook failed', error)
    }
  })

  // 插件卸载时解除所有 restriction；agent 自身销毁时由 agent/disposed 处理。
  ctx.effect(() => () => {
    for (const rec of agents.values()) rec.dispose?.()
    agents.clear()
  })
}
