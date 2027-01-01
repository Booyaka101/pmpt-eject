/**
 * Cross-provider Prompt IR and target compilers for rescued OpenAI prompts.
 *
 * Compiles expanded or captured prompt payloads into typed request payloads
 * for Anthropic Messages, Gemini Interactions, and xAI Responses with
 * explicit structured warnings whenever a field is lossy, defaulted, or dropped.
 *
 * Zero runtime dependencies.
 */

import { PLACEHOLDER_RE, flattenContent } from './capture.mjs'

export const IR_VERSION = 1

export const TARGETS = Object.freeze(['anthropic', 'gemini-interactions', 'xai-responses'])

const OPENAI_MODEL_RE = /^(?:gpt-|o1|o3|o4|chatgpt-|text-|davinci|curie|babbage|ada)/i

const KNOWN_INPUT_KEYS = new Set([
  'irVersion',
  'id',
  'promptId',
  'version',
  'promptVersion',
  'model',
  'instructions',
  'messages',
  'input',
  'variables',
  'unresolved',
  'capturedAt',
  'parameters',
  'extra',
  'temperature',
  'top_p',
  'topP',
  'max_output_tokens',
  'maxOutputTokens',
  'max_tokens',
  'reasoning',
  'tools',
  'tool_choice',
  'toolChoice',
  'parallel_tool_calls',
  'parallelToolCalls',
  'response_format',
  'responseFormat',
  'text',
  'store',
  'previous_response_id',
  'previousResponseId',
  'metadata',
])

function findPlaceholders(text) {
  if (typeof text !== 'string') return []
  const out = []
  for (const m of text.matchAll(PLACEHOLDER_RE)) out.push(m[1])
  return out
}

function normaliseRole(role) {
  return typeof role === 'string' && role.trim() ? role.trim().toLowerCase() : 'user'
}

function normaliseMessages(raw, droppedParts) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((m) => m && typeof m === 'object')
    .map((m) => {
      const flattened = flattenContent(m.content, droppedParts)
      const content =
        flattened !== null
          ? flattened
          : typeof m.content === 'object' && m.content !== null
            ? ''
            : String(m.content ?? '')
      const msg = {
        role: normaliseRole(m.role),
        content,
      }
      if (typeof m.name === 'string' && m.name) msg.name = m.name
      if (typeof m.tool_call_id === 'string' && m.tool_call_id) msg.toolCallId = m.tool_call_id
      else if (typeof m.toolCallId === 'string' && m.toolCallId) msg.toolCallId = m.toolCallId
      return msg
    })
}

/**
 * Convert an expanded prompt, a captured store version body, or an OpenAI
 * Responses API request object into a canonical cross-provider Prompt IR.
 *
 * @param {Record<string, any>} source
 * @returns {object}
 */
export function toPromptIR(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('toPromptIR(source) expects a prompt object or expanded payload.')
  }

  if (source.irVersion === IR_VERSION && Array.isArray(source.messages) && source.parameters && typeof source.parameters === 'object') {
    const droppedParts = Array.isArray(source.droppedContentParts) ? [...source.droppedContentParts] : []
    return {
      ...source,
      messages: normaliseMessages(source.messages, droppedParts),
      variables: [...(source.variables ?? [])],
      unresolved: [...(source.unresolved ?? [])],
      parameters: { ...source.parameters },
      extra: { ...(source.extra ?? {}) },
      ...(droppedParts.length ? { droppedContentParts: droppedParts } : {}),
    }
  }

  const instructions = typeof source.instructions === 'string' ? source.instructions : null
  const droppedParts = []
  const rawMessages = source.messages ?? source.input ?? []
  const messages =
    typeof rawMessages === 'string'
      ? (rawMessages.length > 0 ? [{ role: 'user', content: rawMessages }] : [])
      : normaliseMessages(rawMessages, droppedParts)
  const model = typeof source.model === 'string' && source.model.trim() ? source.model.trim() : null

  const detectedPlaceholders = new Set([
    ...findPlaceholders(instructions ?? ''),
    ...messages.flatMap((m) => findPlaceholders(m.content)),
  ])
  const variables = [...new Set([...(Array.isArray(source.variables) ? source.variables : []), ...detectedPlaceholders])].sort()
  const unresolved = Array.isArray(source.unresolved)
    ? [...new Set(source.unresolved)].sort()
    : [...detectedPlaceholders].sort()

  const parameters = {}
  if (source.temperature !== undefined) parameters.temperature = source.temperature
  if (source.top_p !== undefined || source.topP !== undefined) parameters.topP = source.top_p ?? source.topP
  if (source.max_output_tokens !== undefined || source.maxOutputTokens !== undefined || source.max_tokens !== undefined) {
    parameters.maxOutputTokens = source.max_output_tokens ?? source.maxOutputTokens ?? source.max_tokens
  }
  if (source.reasoning !== undefined) parameters.reasoning = source.reasoning
  if (source.tools !== undefined) parameters.tools = source.tools
  if (source.tool_choice !== undefined || source.toolChoice !== undefined) {
    parameters.toolChoice = source.tool_choice ?? source.toolChoice
  }
  if (source.parallel_tool_calls !== undefined || source.parallelToolCalls !== undefined) {
    parameters.parallelToolCalls = source.parallel_tool_calls ?? source.parallelToolCalls
  }
  const responseFormat = source.response_format ?? source.responseFormat ?? source.text?.format
  if (responseFormat !== undefined) parameters.responseFormat = responseFormat
  if (source.store !== undefined) parameters.store = source.store
  if (source.previous_response_id !== undefined || source.previousResponseId !== undefined) {
    parameters.previousResponseId = source.previous_response_id ?? source.previousResponseId
  }
  if (source.metadata !== undefined) parameters.metadata = source.metadata

  const extra = {}
  for (const [k, v] of Object.entries(source)) {
    if (!KNOWN_INPUT_KEYS.has(k) && v !== undefined) extra[k] = v
  }

  return {
    irVersion: IR_VERSION,
    id: source.id ?? source.promptId ?? null,
    version: source.version ?? source.promptVersion ?? null,
    model,
    instructions,
    messages,
    variables,
    unresolved,
    parameters,
    extra,
    ...(droppedParts.length ? { droppedContentParts: droppedParts } : {}),
  }
}

function warn(warnings, code, field, message, severity = 'warning') {
  warnings.push({ code, field, severity, message })
}

function isLossy(warnings) {
  return warnings.some((w) => w.severity !== 'info')
}

function checkUnresolvedAndExtra(ir, warnings, target) {
  if (Array.isArray(ir.droppedContentParts) && ir.droppedContentParts.length > 0) {
    warn(
      warnings,
      'CONTENT_PART_DROPPED',
      'messages',
      `Dropped non-text content part(s) while flattening message content for ${target}: ${ir.droppedContentParts.join(', ')}.`,
    )
  }
  if (ir.unresolved.length > 0) {
    warn(
      warnings,
      'UNRESOLVED_PLACEHOLDERS',
      'variables',
      `Prompt still contains unresolved placeholders: ${ir.unresolved.join(', ')}`,
    )
  }
  for (const key of Object.keys(ir.extra)) {
    warn(warnings, 'UNKNOWN_FIELD_DROPPED', key, `Field "${key}" has no mapping in ${target} and was dropped.`)
  }
}

function resolveModel(ir, opts, target, warnings) {
  if (typeof opts.model === 'string' && opts.model.trim()) return opts.model.trim()
  if (ir.model) {
    if (OPENAI_MODEL_RE.test(ir.model)) {
      warn(
        warnings,
        'MODEL_NOT_MAPPED',
        'model',
        `OpenAI model "${ir.model}" was passed through unchanged to ${target}; supply opts.model to map it to a native model.`,
      )
    }
    return ir.model
  }
  return null
}

function extractFunctionTool(tool) {
  if (!tool || typeof tool !== 'object') return null
  if (tool.type === 'function') {
    const fn = tool.function && typeof tool.function === 'object' ? tool.function : tool
    if (typeof fn.name === 'string' && fn.name) {
      return {
        name: fn.name,
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters: fn.parameters ?? { type: 'object', properties: {} },
        strict: fn.strict,
      }
    }
  }
  return null
}

/**
 * Compile a Prompt IR (or expanded/captured prompt) to Anthropic Messages API format.
 *
 * @param {object} input
 * @param {{ model?: string, defaultMaxTokens?: number }} [opts]
 * @returns {{ target: 'anthropic', payload: object, warnings: Array<{code:string,field:string,severity:string,message:string}>, lossy: boolean }}
 */
export function compileToAnthropic(input, opts = {}) {
  const ir = toPromptIR(input)
  const warnings = []
  const payload = {}

  const model = resolveModel(ir, opts, 'anthropic', warnings)
  if (model) payload.model = model

  const systemParts = []
  if (ir.instructions) systemParts.push(ir.instructions)

  const messages = []
  for (const m of ir.messages) {
    if (m.role === 'system' || m.role === 'developer') {
      systemParts.push(m.content)
      warn(
        warnings,
        'SYSTEM_MESSAGE_FOLDED',
        'messages',
        `Message with role "${m.role}" was folded into top-level Anthropic "system" field.`,
      )
      continue
    }
    if (m.role === 'user' || m.role === 'assistant') {
      messages.push({ role: m.role, content: m.content })
      continue
    }
    messages.push({ role: 'user', content: m.content })
    warn(
      warnings,
      'ROLE_DOWNGRADED',
      'messages',
      `Message role "${m.role}" is not a native Anthropic message role and was downgraded to "user".`,
    )
  }

  if (messages.length > 0 && messages[0].role !== 'user') {
    warn(
      warnings,
      'LEADING_NON_USER_MESSAGE',
      'messages',
      `Anthropic Messages expects the first message to have role "user", got "${messages[0].role}".`,
    )
  }
  for (let i = 1; i < messages.length; i++) {
    if (messages[i].role === messages[i - 1].role) {
      warn(
        warnings,
        'CONSECUTIVE_SAME_ROLE',
        'messages',
        `Adjacent "${messages[i].role}" messages at index ${i - 1} and ${i} may need merging for Anthropic Messages.`,
      )
      break
    }
  }

  if (systemParts.length) payload.system = systemParts.join('\n\n')
  payload.messages = messages

  const p = ir.parameters
  if (p.maxOutputTokens !== undefined) {
    payload.max_tokens = p.maxOutputTokens
  } else {
    payload.max_tokens = opts.defaultMaxTokens ?? 4096
    warn(
      warnings,
      'DEFAULT_MAX_TOKENS_APPLIED',
      'max_tokens',
      `Anthropic Messages requires "max_tokens"; defaulted to ${payload.max_tokens}.`,
      'info',
    )
  }

  if (p.temperature !== undefined) payload.temperature = p.temperature
  if (p.topP !== undefined) payload.top_p = p.topP
  if (p.temperature !== undefined && p.topP !== undefined) {
    warn(
      warnings,
      'BOTH_TEMPERATURE_AND_TOP_P',
      'top_p',
      'Anthropic models discourage or reject setting both "temperature" and "top_p" together.',
    )
  }

  if (Array.isArray(p.tools)) {
    const mappedTools = []
    for (const tool of p.tools) {
      const fn = extractFunctionTool(tool)
      if (fn) {
        const entry = { name: fn.name, description: fn.description, input_schema: fn.parameters }
        if (fn.strict !== undefined) {
          warn(
            warnings,
            'TOOL_STRICT_DROPPED',
            'tools',
            `OpenAI strict-schema flag on tool "${fn.name}" has no direct Anthropic equivalent and was dropped.`,
          )
        }
        mappedTools.push(entry)
      } else {
        warn(
          warnings,
          'UNSUPPORTED_BUILTIN_TOOL',
          'tools',
          `OpenAI tool type "${tool?.type ?? 'unknown'}" cannot be losslessly compiled to Anthropic tools and was omitted.`,
        )
      }
    }
    if (mappedTools.length) payload.tools = mappedTools
  }

  if (p.toolChoice !== undefined) {
    if (p.toolChoice === 'auto') payload.tool_choice = { type: 'auto' }
    else if (p.toolChoice === 'required') payload.tool_choice = { type: 'any' }
    else if (p.toolChoice === 'none') {
      warn(warnings, 'TOOL_CHOICE_NONE_LOSSY', 'tool_choice', 'Anthropic does not accept tool_choice="none"; omit tools to forbid calls.')
    } else if (p.toolChoice && typeof p.toolChoice === 'object') {
      const toolName =
        typeof p.toolChoice.name === 'string' && p.toolChoice.name
          ? p.toolChoice.name
          : p.toolChoice.type === 'function' && typeof p.toolChoice.function?.name === 'string' && p.toolChoice.function.name
            ? p.toolChoice.function.name
            : null
      if (toolName) {
        payload.tool_choice = { type: 'tool', name: toolName }
      } else {
        warn(warnings, 'TOOL_CHOICE_LOSSY', 'tool_choice', 'Custom OpenAI tool_choice shape could not be mapped to Anthropic.')
      }
    } else {
      warn(warnings, 'TOOL_CHOICE_LOSSY', 'tool_choice', 'Custom OpenAI tool_choice shape could not be mapped to Anthropic.')
    }
  }

  if (p.parallelToolCalls === false) {
    payload.tool_choice = { ...(payload.tool_choice ?? { type: 'auto' }), disable_parallel_tool_use: true }
  } else if (p.parallelToolCalls !== undefined) {
    warn(warnings, 'PARALLEL_TOOL_CALLS_INFO', 'parallel_tool_calls', 'Anthropic enables parallel tool use by default.', 'info')
  }

  if (p.responseFormat !== undefined) {
    warn(
      warnings,
      'RESPONSE_FORMAT_LOSSY',
      'response_format',
      'OpenAI structured response_format/text.format has no identical field on Anthropic Messages and was dropped.',
    )
  }
  if (p.reasoning !== undefined) {
    warn(
      warnings,
      'REASONING_CONFIG_LOSSY',
      'reasoning',
      'OpenAI reasoning parameters do not map 1:1 to Anthropic extended thinking budget and were dropped.',
    )
  }
  if (p.store !== undefined) {
    warn(warnings, 'STORE_FLAG_DROPPED', 'store', 'Anthropic Messages does not support OpenAI "store" persistence flag.')
  }
  if (p.previousResponseId !== undefined) {
    warn(
      warnings,
      'STATEFUL_CHAIN_DROPPED',
      'previous_response_id',
      'Anthropic Messages is stateless; "previous_response_id" was dropped.',
    )
  }
  if (p.metadata && typeof p.metadata === 'object') {
    if (typeof p.metadata.user_id === 'string') {
      payload.metadata = { user_id: p.metadata.user_id }
    }
    const droppedKeys = Object.keys(p.metadata).filter((k) => k !== 'user_id')
    if (droppedKeys.length) {
      warn(
        warnings,
        'METADATA_KEYS_DROPPED',
        'metadata',
        `Anthropic metadata only supports "user_id"; dropped keys: ${droppedKeys.join(', ')}.`,
      )
    }
  }

  checkUnresolvedAndExtra(ir, warnings, 'anthropic')
  return { target: 'anthropic', payload, warnings, lossy: isLossy(warnings) }
}

/**
 * Compile a Prompt IR (or expanded/captured prompt) to Google Gemini Interactions API format.
 *
 * @param {object} input
 * @param {{ model?: string }} [opts]
 * @returns {{ target: 'gemini-interactions', payload: object, warnings: Array<{code:string,field:string,severity:string,message:string}>, lossy: boolean }}
 */
export function compileToGeminiInteractions(input, opts = {}) {
  const ir = toPromptIR(input)
  const warnings = []
  const payload = {}

  const model = resolveModel(ir, opts, 'gemini-interactions', warnings)
  if (model) payload.model = model

  const systemParts = []
  if (ir.instructions) systemParts.push(ir.instructions)

  const turns = []
  for (const m of ir.messages) {
    if (m.role === 'system' || m.role === 'developer') {
      systemParts.push(m.content)
      warn(
        warnings,
        'SYSTEM_MESSAGE_FOLDED',
        'messages',
        `Message with role "${m.role}" was folded into Gemini Interactions "system_instruction".`,
      )
      continue
    }
    if (m.role === 'assistant') {
      turns.push({ role: 'model', content: m.content })
      continue
    }
    if (m.role === 'user') {
      turns.push({ role: 'user', content: m.content })
      continue
    }
    turns.push({ role: 'user', content: m.content })
    warn(
      warnings,
      'ROLE_DOWNGRADED',
      'messages',
      `Message role "${m.role}" is not a native Gemini Interactions role and was downgraded to "user".`,
    )
  }

  if (systemParts.length) payload.system_instruction = systemParts.join('\n\n')
  payload.input = turns

  const p = ir.parameters
  const generationConfig = {}
  if (p.temperature !== undefined) generationConfig.temperature = p.temperature
  if (p.topP !== undefined) generationConfig.top_p = p.topP
  if (p.maxOutputTokens !== undefined) generationConfig.max_output_tokens = p.maxOutputTokens
  if (Object.keys(generationConfig).length) payload.generation_config = generationConfig

  if (Array.isArray(p.tools)) {
    const mappedTools = []
    for (const tool of p.tools) {
      const fn = extractFunctionTool(tool)
      if (fn) {
        const decl = {
          type: 'function',
          name: fn.name,
          description: fn.description,
          parameters: fn.parameters,
        }
        if (fn.strict !== undefined) {
          warn(
            warnings,
            'TOOL_STRICT_DROPPED',
            'tools',
            `OpenAI strict-schema flag on tool "${fn.name}" was dropped for Gemini Interactions.`,
          )
        }
        mappedTools.push(decl)
      } else {
        warn(
          warnings,
          'UNSUPPORTED_BUILTIN_TOOL',
          'tools',
          `OpenAI tool type "${tool?.type ?? 'unknown'}" cannot be losslessly compiled to Gemini Interactions tools and was omitted.`,
        )
      }
    }
    if (mappedTools.length) payload.tools = mappedTools
  }

  if (p.toolChoice !== undefined) {
    warn(
      warnings,
      'TOOL_CHOICE_LOSSY',
      'tool_choice',
      'OpenAI "tool_choice" semantics differ in Gemini Interactions and were dropped.',
    )
  }
  if (p.parallelToolCalls !== undefined) {
    warn(
      warnings,
      'PARALLEL_TOOL_CALLS_DROPPED',
      'parallel_tool_calls',
      'Gemini Interactions does not expose OpenAI "parallel_tool_calls" and the field was dropped.',
    )
  }
  if (p.responseFormat !== undefined) {
    const jsonSchema =
      p.responseFormat?.type === 'json_schema'
        ? (p.responseFormat.schema ?? p.responseFormat.json_schema?.schema)
        : null
    if (jsonSchema) {
      payload.response_format = jsonSchema
    } else if (p.responseFormat?.type === 'json_object') {
      payload.response_mime_type = 'application/json'
    } else {
      warn(
        warnings,
        'RESPONSE_FORMAT_LOSSY',
        'response_format',
        `Response format "${p.responseFormat?.type ?? 'custom'}" could not be losslessly mapped to Gemini Interactions.`,
      )
    }
  }
  if (p.reasoning !== undefined) {
    warn(
      warnings,
      'REASONING_CONFIG_LOSSY',
      'reasoning',
      'OpenAI reasoning parameters do not map 1:1 to Gemini thinking config and were dropped.',
    )
  }
  if (p.store !== undefined) payload.store = Boolean(p.store)
  if (p.previousResponseId !== undefined) {
    payload.previous_interaction_id = p.previousResponseId
    warn(
      warnings,
      'CROSS_PROVIDER_STATE_ID',
      'previous_response_id',
      'Mapped "previous_response_id" to "previous_interaction_id"; an OpenAI response id cannot be resumed directly on Gemini.',
    )
  }
  if (p.metadata !== undefined) {
    warn(
      warnings,
      'METADATA_DROPPED',
      'metadata',
      'Gemini Interactions does not accept OpenAI arbitrary "metadata" map and it was dropped.',
    )
  }

  checkUnresolvedAndExtra(ir, warnings, 'gemini-interactions')
  return { target: 'gemini-interactions', payload, warnings, lossy: isLossy(warnings) }
}

const XAI_PASSTHROUGH_TOOLS = new Set(['web_search', 'x_search', 'code_execution'])

/**
 * Compile a Prompt IR (or expanded/captured prompt) to xAI Responses API format.
 *
 * @param {object} input
 * @param {{ model?: string }} [opts]
 * @returns {{ target: 'xai-responses', payload: object, warnings: Array<{code:string,field:string,severity:string,message:string}>, lossy: boolean }}
 */
export function compileToXaiResponses(input, opts = {}) {
  const ir = toPromptIR(input)
  const warnings = []
  const payload = {}

  const model = resolveModel(ir, opts, 'xai-responses', warnings)
  if (model) payload.model = model
  if (ir.instructions !== null) payload.instructions = ir.instructions
  payload.input = ir.messages.map((m) => ({ role: m.role, content: m.content }))

  const p = ir.parameters
  if (p.temperature !== undefined) payload.temperature = p.temperature
  if (p.topP !== undefined) payload.top_p = p.topP
  if (p.maxOutputTokens !== undefined) payload.max_output_tokens = p.maxOutputTokens

  if (Array.isArray(p.tools)) {
    const mappedTools = []
    for (const tool of p.tools) {
      const fn = extractFunctionTool(tool)
      if (fn) {
        mappedTools.push({
          type: 'function',
          name: fn.name,
          description: fn.description,
          parameters: fn.parameters,
          ...(fn.strict !== undefined ? { strict: fn.strict } : {}),
        })
      } else if (tool && typeof tool.type === 'string' && XAI_PASSTHROUGH_TOOLS.has(tool.type)) {
        mappedTools.push({ ...tool })
      } else if (tool?.type === 'web_search_preview') {
        mappedTools.push({ type: 'web_search' })
        warn(
          warnings,
          'TOOL_TYPE_REMAPPED',
          'tools',
          'Remapped OpenAI built-in "web_search_preview" to xAI "web_search" (provider options may differ).',
        )
      } else {
        warn(
          warnings,
          'UNSUPPORTED_BUILTIN_TOOL',
          'tools',
          `OpenAI tool type "${tool?.type ?? 'unknown'}" has no xAI Responses equivalent and was omitted.`,
        )
      }
    }
    if (mappedTools.length) payload.tools = mappedTools
  }

  if (p.toolChoice !== undefined) payload.tool_choice = p.toolChoice
  if (p.parallelToolCalls !== undefined) payload.parallel_tool_calls = Boolean(p.parallelToolCalls)
  if (p.responseFormat !== undefined) payload.text = { format: p.responseFormat }
  if (p.store !== undefined) payload.store = Boolean(p.store)
  if (p.previousResponseId !== undefined) {
    payload.previous_response_id = p.previousResponseId
    warn(
      warnings,
      'CROSS_PROVIDER_STATE_ID',
      'previous_response_id',
      'Preserved "previous_response_id", but an OpenAI response id cannot be resumed directly on xAI Responses.',
    )
  }
  if (p.reasoning !== undefined) {
    if (typeof p.reasoning === 'object' && p.reasoning !== null && typeof p.reasoning.effort === 'string') {
      payload.reasoning = { effort: p.reasoning.effort }
      const extraKeys = Object.keys(p.reasoning).filter((k) => k !== 'effort')
      if (extraKeys.length) {
        warn(
          warnings,
          'REASONING_CONFIG_LOSSY',
          'reasoning',
          `Only reasoning.effort was preserved for xAI Responses; dropped keys: ${extraKeys.join(', ')}.`,
        )
      }
    } else {
      warn(
        warnings,
        'REASONING_CONFIG_LOSSY',
        'reasoning',
        'Unsupported OpenAI reasoning object shape was dropped for xAI Responses.',
      )
    }
  }
  if (p.metadata !== undefined) {
    warn(
      warnings,
      'METADATA_DROPPED',
      'metadata',
      'OpenAI "metadata" field was dropped for xAI Responses to avoid schema rejection.',
    )
  }

  checkUnresolvedAndExtra(ir, warnings, 'xai-responses')
  return { target: 'xai-responses', payload, warnings, lossy: isLossy(warnings) }
}

/**
 * Compile a prompt or IR to the requested provider target.
 *
 * @param {object} input
 * @param {'anthropic'|'gemini-interactions'|'xai-responses'} target
 * @param {object} [opts]
 */
export function compilePromptIR(input, target, opts = {}) {
  switch (target) {
    case 'anthropic':
      return compileToAnthropic(input, opts)
    case 'gemini-interactions':
      return compileToGeminiInteractions(input, opts)
    case 'xai-responses':
      return compileToXaiResponses(input, opts)
    default:
      throw new RangeError(`Unknown IR target "${target}". Expected one of: ${TARGETS.join(', ')}.`)
  }
}
