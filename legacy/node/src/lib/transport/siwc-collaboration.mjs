const CLIENT_NAMESPACE = 'collaboration'
const MESSAGE_TOOLS = new Set(['spawn_agent', 'send_message', 'followup_task'])

function isMessageTool(tool) {
  return (
    tool?.type === 'function' && MESSAGE_TOOLS.has(tool.name) && tool.parameters?.properties?.message?.type === 'string'
  )
}

function renameCall(item, from, to, flatNames) {
  if (!['function', 'function_call', 'custom', 'custom_tool_call'].includes(item?.type)) return item
  return renameToolName(item, from, to, flatNames)
}

function renameToolName(item, from, to, flatNames) {
  if (item.namespace === from) return { ...item, namespace: to }
  if ((item.namespace && item.namespace !== 'functions') || typeof item.name !== 'string' || flatNames?.has(item.name))
    return item
  for (const prefix of [from + '.', from + '__']) {
    if (item.name.startsWith(prefix)) return { ...item, namespace: to, name: item.name.slice(prefix.length) }
  }
  return item
}

function renameChoice(choice, from, to, flatNames) {
  if (choice?.type === 'namespace' && choice.name === from) return { ...choice, name: to }
  if (choice?.allowed_tools)
    return { ...choice, allowed_tools: renameChoice(choice.allowed_tools, from, to, flatNames) }
  if (!Array.isArray(choice?.tools)) return renameCall(choice, from, to, flatNames)
  const tools = choice.tools.map((tool) => renameChoice(tool, from, to, flatNames))
  return tools.some((tool, i) => tool !== choice.tools[i]) ? { ...choice, tools } : choice
}

// SIWC reserves collaboration.spawn_agent and checks its schema. Use the CPA namespace for the plaintext functions.
export function prepareSiwcCollaboration(body, inherited) {
  const definitions = Array.isArray(body.tools) ? [...body.tools] : []
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item?.type === 'additional_tools' && Array.isArray(item.tools)) {
      for (const tool of item.tools) definitions.push(tool)
    }
  }
  const isCollaboration = (tool) =>
    tool?.type === 'namespace' && tool.name === CLIENT_NAMESPACE && Array.isArray(tool.tools)
  if (!inherited && !definitions.some((tool) => isCollaboration(tool) && tool.tools.some(isMessageTool))) return null
  const names = new Set(definitions.map((tool) => tool?.name).filter((name) => typeof name === 'string'))
  for (const name of inherited?.names || []) names.add(name)
  const taken = new Set(Array.from(names, (name) => name.split(/\.|__/, 1)[0]))
  let alias = 'collaboration-optimize'
  for (let suffix = 2; taken.has(alias); suffix++) alias = 'collaboration-optimize-' + suffix
  const plaintext = new Set(inherited?.plaintext)
  function renameTools(tools) {
    return tools.map((ns) =>
      isCollaboration(ns) ? { ...ns, name: alias, tools: ns.tools.map(plaintextMessageTool) } : ns,
    )
  }
  function plaintextMessageTool(tool) {
    if (!isMessageTool(tool)) return tool
    const properties = tool.parameters.properties
    if (!Object.entries(properties).some(([key, spec]) => key !== 'message' && spec?.encrypted === true)) {
      plaintext.add(tool.name)
    }
    const { encrypted, ...message } = properties.message
    return { ...tool, parameters: { ...tool.parameters, properties: { ...properties, message } } }
  }
  if (Array.isArray(body.tools)) body.tools = renameTools(body.tools)
  if (Array.isArray(body.input)) {
    body.input = body.input.map((item) => {
      if (item?.type === 'additional_tools' && Array.isArray(item.tools)) {
        return { ...item, tools: renameTools(item.tools) }
      }
      return renameCall(item, CLIENT_NAMESPACE, alias, names)
    })
  }
  if (body.tool_choice) body.tool_choice = renameChoice(body.tool_choice, CLIENT_NAMESPACE, alias, names)
  return { alias, plaintext, explicitArgs: new Map(), replayItem: (item) => renameCall(item, CLIENT_NAMESPACE, alias, names),
    defaults: { alias, names: [...names], plaintext: [...plaintext] } }
}

export function restoreSiwcCollaboration(event, { alias, plaintext, explicitArgs }) {
  let changed = false
  function restore(item, complete) {
    const restored = renameCall(item, alias, CLIENT_NAMESPACE)
    if (restored === item) return item
    changed = true
    if (restored.type === 'function_call' && plaintext.has(restored.name)) {
      if (restored.encrypted_function_args != null) {
        if (restored.call_id && restored.encrypted_function_args.length) {
          explicitArgs.set(restored.call_id, restored.encrypted_function_args)
        }
      } else if (complete) {
        // Codex treats an omitted list as encrypted. An explicit empty list delivers a plaintext message.
        restored.encrypted_function_args = explicitArgs.get(restored.call_id) || []
      }
    }
    return restored
  }
  if (event.type === 'response.function_call_arguments.done') {
    const renamed = renameToolName(event, alias, CLIENT_NAMESPACE)
    if (renamed !== event) {
      Object.assign(event, renamed)
      changed = true
    }
  }
  if (event.item) event.item = restore(event.item, event.type === 'response.output_item.done')
  if (Array.isArray(event.response?.output)) {
    event.response.output = event.response.output.map((item) => restore(item, true))
  }
  if (Array.isArray(event.response?.tools)) {
    event.response.tools = event.response.tools.map((tool) => {
      if (tool?.type !== 'namespace' || tool.name !== alias) return tool
      changed = true
      return { ...tool, name: CLIENT_NAMESPACE }
    })
  }
  if (event.response?.tool_choice) {
    const choice = renameChoice(event.response.tool_choice, alias, CLIENT_NAMESPACE)
    if (choice !== event.response.tool_choice) {
      event.response.tool_choice = choice
      changed = true
    }
  }
  return changed
}
