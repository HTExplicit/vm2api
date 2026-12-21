import { createHash } from 'node:crypto'

const DAY = 86_400_000
const deadlines = new Map()
const clockItems = new Set(['clock_call', 'clock_call_output', 'reasoning_deadline'])
const utc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
const developer = (text) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })

// Only the suffix after the latest final answer can start a new budget.
// Tool calls, assistant commentary and additional user instructions share it.
function currentTurn(input) {
  let final = -1
  let user = -1
  for (const [i, item] of input.entries()) {
    if (item?.role === 'assistant' && item.phase !== 'commentary') {
      final = i
      user = -1
    } else if (item?.role === 'user' && user < 0) user = i
  }
  return { final, user }
}

function deadlineFor(input, scope, turn, supplied, now) {
  const hash = createHash('sha256').update(JSON.stringify(scope))
  // Only keep the digest, never prompts or API keys. The first user after
  // a final answer also distinguishes identical tasks in successive turns.
  hash.update(JSON.stringify([turn.final, input[turn.final]?.id, input[turn.user]]))
  const key = hash.digest('hex')
  const existing = deadlines.get(key)
  if (supplied == null && existing?.expires > now) return existing.deadline
  const deadline = supplied ?? now + DAY
  deadlines.delete(key)
  if (deadlines.size >= 4096) deadlines.delete(deadlines.keys().next().value)
  deadlines.set(key, { deadline, expires: now + DAY })
  return deadline
}

function translateSetting(item) {
  if (item.reasoning?.experimental?.persistent == null) return item
  const { experimental, ...rest } = item.reasoning
  const { persistent, ...others } = experimental
  const reasoning = { ...rest, effort: 'disabled' }
  if (Object.keys(others).length) reasoning.experimental = others
  return { ...item, reasoning }
}

function withoutClock(tools) {
  return tools.filter((tool) => tool?.type !== 'clock')
}

function instructionText(messages, tools) {
  const names = new Set(tools.map((tool) => tool?.name))
  const asyncChannel = names.has('send_message_to_user_async') ? 'send_message_to_user_async' : 'the progress channel'
  const mode = messages.persistent_instructions
    .replace(/{{\s*approval_request_channel\s*}}/g, '')
    .replace(/{{\s*async_message_tool\s*}}|`functions\.send_message_to_user_async`/g, asyncChannel)
    .split('\n\n')
    .filter((paragraph) => names.has('update_up_next') || !paragraph.includes('update_up_next'))
    .map((paragraph) =>
      paragraph.startsWith('The system-provided deadline refreshes')
        ? 'The UTC deadline stays fixed for this turn, including tool calls and additional instructions.'
        : paragraph,
    )
    .join('\n\n')
  const budget = messages.persistent_turn_budget.instructions
  return {
    mode,
    budget: names.has('clock.curr_time') ? budget : budget.replaceAll('clock.curr_time', 'the UTC time reminder'),
  }
}

// Called on a per-attempt copy of the expanded request, never on a WS replay
// snapshot. Re-rendering a retry updates the reminder without duplicating it.
export function sdkCodexBody(body, config, messages, scope, now = Date.now()) {
  if (!config?.sdkSeen) return body
  const next = { ...translateSetting(body) }
  const input = []
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (clockItems.has(item?.type)) continue
    input.push(item?.type === 'configuration_update' ? translateSetting(item) : item)
  }
  next.input = input
  if (Array.isArray(body.tools)) next.tools = withoutClock(body.tools)
  const choice = body.tool_choice
  if (choice?.type === 'clock' || (choice === 'required' && !next.tools?.length)) delete next.tool_choice
  if (choice?.type === 'allowed_tools' && Array.isArray(choice.tools)) {
    const tools = withoutClock(choice.tools)
    if (tools.length) next.tool_choice = { ...choice, tools }
    else delete next.tool_choice
  }
  if (!config.sdk || body.generate === false) return next

  const turn = currentTurn(input)
  const deadline = deadlineFor(input, scope, turn, config.deadline, now)
  const { mode, budget } = instructionText(messages, next.tools || [])
  const template = messages.persistent_turn_budget.deadline_template
  const cutoff = /{{\s*deadline\s*}}/.test(template)
    ? template.replace(/{{\s*deadline\s*}}/g, utc(deadline))
    : template + ' ' + utc(deadline)
  let prefix = 0
  while (['system', 'developer'].includes(input[prefix]?.role)) prefix++
  const hasMode = input.some(
    (item) =>
      item?.role === 'developer' &&
      (Array.isArray(item.content) ? item.content : [{ text: item.content }]).some(
        (part) => typeof part?.text === 'string' && part.text.trim().startsWith('<persistent_mode>'),
      ),
  )
  const at = turn.user < 0 ? input.length : turn.user
  input.splice(at, 0, developer('<developer_instructions>' + budget + '</developer_instructions>\n\n' + cutoff))
  if (!hasMode) input.splice(prefix, 0, developer('<persistent_mode>\n' + mode + '\n</persistent_mode>'))
  input.push(developer('<current_time_reminder>It is ' + utc(now) + '.</current_time_reminder>'))
  return next
}
