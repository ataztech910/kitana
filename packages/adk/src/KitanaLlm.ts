import { BaseLlm, LLMRegistry } from '@google/adk'
import type { BaseLlmConnection, LlmRequest, LlmResponse } from '@google/adk'
import type { Content, ContentUnion, FunctionCall, FunctionDeclaration, Part } from '@google/genai'
import { createRouter } from '@kitana-sdk/core'
import type { CompleteResponse, Message, ProviderName, RouterConfig } from '@kitana-sdk/core'

const MODEL_PREFIX = 'kitana/'

function partText(part: Part): string {
  return typeof part.text === 'string' ? part.text : ''
}

function partToMessageText(part: Part): string {
  if (typeof part.text === 'string') return part.text

  if (part.functionCall?.name) {
    return `You called function ${part.functionCall.name} with args: ${JSON.stringify(part.functionCall.args ?? {})}`
  }

  if (part.functionResponse?.name) {
    return `Function ${part.functionResponse.name} returned: ${JSON.stringify(part.functionResponse.response ?? {})}`
  }

  return ''
}

// Wording matters: CLI providers (e.g. `claude -p`) are agents with native tools of their own. Plain "available tools"
// makes them look these names up in their own tool system and give up, so the text says these are functions of a
// text protocol that the caller executes.
function toolCallingInstructions(declarations: FunctionDeclaration[]): string {
  return [
    'You can use the following functions through a text protocol. They are NOT your native tools — do not look them up or call them with your own tool system.',
    JSON.stringify(declarations, null, 2),
    '',
    'To call a function, reply with ONLY this JSON object and nothing else — no markdown, no explanations:',
    '{"tool_call":{"name":"<function name>","args":{}}}',
    'The caller runs the function and sends you its result in the next message.',
    'Use only the functions listed above and pass args that match their JSON Schema.',
    'If no function call is needed, reply with plain text.'
  ].join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function jsonObjectCandidates(text: string): string[] {
  const trimmed = text.trim()
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  const source = fenced?.[1]?.trim() ?? trimmed
  const candidates = [source]
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]

    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }

    if (char === '"') {
      inString = true
    } else if (char === '{') {
      if (depth === 0) start = index
      depth += 1
    } else if (char === '}' && depth > 0) {
      depth -= 1
      if (depth === 0 && start >= 0) candidates.push(source.slice(start, index + 1))
    }
  }

  return [...new Set(candidates)]
}

function toFunctionCall(candidate: string, allowedNames: ReadonlySet<string>): FunctionCall | undefined {
  try {
    const parsed: unknown = JSON.parse(candidate)
    if (!isRecord(parsed) || !isRecord(parsed.tool_call)) return undefined

    const name = parsed.tool_call.name
    const args = parsed.tool_call.args
    if (typeof name !== 'string' || !allowedNames.has(name) || !isRecord(args)) return undefined

    return { name, args }
  } catch {
    // Provider output is untrusted text; malformed JSON is a normal text response.
    return undefined
  }
}

// Models regularly drop the last closing brace(s) of a nested tool call — seen with claude -p:
// `{"tool_call":{"name":"x","args":{"request":"…"}}` (two braces instead of three). Such an answer is still clearly a
// tool call; without repair it leaks to the caller as raw JSON text and the agent loop stops.
const TOOL_CALL_START = /^\s*(?:```(?:json)?\s*)?\{\s*"tool_call"\s*:/

function repairTruncated(text: string): string[] {
  if (!TOOL_CALL_START.test(text)) return []
  const body = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  return [1, 2, 3].map(missing => body + '}'.repeat(missing))
}

// Seen with claude -p: a tool call followed by tags from the model's own tool
// format ("…]}}</parameter> </invoke>") or by a sentence, sometimes with a
// brace missing as well. Read the JSON from its first brace, minding strings,
// stop where it closes or where non-JSON begins, and close whatever is open.
export function completeToolCall(text: string): string | undefined {
  if (!TOOL_CALL_START.test(text)) return undefined
  const from = text.indexOf('{')
  const closers: string[] = []
  let inString = false
  let escaped = false
  let lastSolid = from
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') { inString = false; lastSolid = i }
      continue
    }
    if (c === '"') inString = true
    else if (c === '{') closers.push('}')
    else if (c === '[') closers.push(']')
    else if (c === '}' || c === ']') {
      if (closers[closers.length - 1] !== c) break
      closers.pop()
      lastSolid = i
      if (!closers.length) return text.slice(from, i + 1)
    } else if (c === '<' || c === '`') break
    else if (!/\s/.test(c)) lastSolid = i
  }
  if (inString) return undefined // cut inside a string: not repairable
  const body = text.slice(from, lastSolid + 1).replace(/,\s*$/, '')
  const open: string[] = []
  let str = false
  let esc = false
  for (const c of body) {
    if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') str = false; continue }
    if (c === '"') str = true
    else if (c === '{') open.push('}')
    else if (c === '[') open.push(']')
    else if (c === '}' || c === ']') open.pop()
  }
  return body + open.reverse().join('')
}

// A parameter value in the XML form: JSON when it is JSON (numbers, arrays,
// objects, booleans), otherwise the text itself.
function xmlParameterValue(raw: string): unknown {
  const value = raw.trim()
  if (/^(?:[[{"]|-?\d|true$|false$|null$)/.test(value)) {
    try {
      return JSON.parse(value)
    } catch {
      // not JSON after all: keep the text
    }
  }
  return value
}

// Claude models sometimes answer in their native tool format instead of the
// JSON one they were asked for (seen with the Anthropic API key path):
//   <invoke name="get_event_outcomes">
//   <parameter name="event_title">Fed rate cut by…?</parameter>
//   </invoke>
// optionally inside <function_calls>. The first invoke of an allowed tool wins.
export function xmlToolCall(text: string, allowedNames: ReadonlySet<string>): FunctionCall | undefined {
  const invoke = /<invoke\s+name="([^"]+)"\s*>([\s\S]*?)(?:<\/invoke>|$)/g
  for (const match of text.matchAll(invoke)) {
    const name = match[1]
    if (!allowedNames.has(name)) continue
    const args: Record<string, unknown> = {}
    for (const parameter of match[2].matchAll(/<parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/parameter>/g)) {
      args[parameter[1]] = xmlParameterValue(parameter[2])
    }
    return { name, args }
  }
  return undefined
}

export function parseToolCall(text: string, allowedNames: ReadonlySet<string>): FunctionCall | undefined {
  const completed = completeToolCall(text)
  for (const candidate of [...jsonObjectCandidates(text), ...repairTruncated(text), ...(completed ? [completed] : [])]) {
    const call = toFunctionCall(candidate, allowedNames)
    if (call) return call
  }

  return xmlToolCall(text, allowedNames)
}

// Token counts for ADK (and anything above it, e.g. cost metering).
function toUsageMetadata(usage: CompleteResponse['usage'] | undefined): LlmResponse['usageMetadata'] {
  if (!usage) return undefined
  return {
    promptTokenCount: usage.promptTokens,
    candidatesTokenCount: usage.completionTokens,
    totalTokenCount: usage.totalTokens,
    ...(usage.cacheReadTokens ? { cachedContentTokenCount: usage.cacheReadTokens } : {})
  }
}

// Bridges router.stream()'s push-style onDelta callback into the pull-style
// async generator generateContentAsync must return. Node is single-threaded,
// so a simple queue + one pending resolver is enough — no locking needed.
class AsyncChannel<T> {
  private readonly queue: T[] = []
  private closed = false
  private failure: unknown
  private wake: (() => void) | undefined

  push(item: T): void {
    this.queue.push(item)
    this.wake?.()
  }

  close(): void {
    this.closed = true
    this.wake?.()
  }

  fail(err: unknown): void {
    this.failure = err
    this.closed = true
    this.wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void> {
    for (;;) {
      if (this.queue.length > 0) {
        yield this.queue.shift() as T
        continue
      }
      if (this.closed) {
        if (this.failure !== undefined) throw this.failure
        return
      }
      await new Promise<void>(resolve => { this.wake = resolve })
    }
  }
}

// @google/genai's ContentUnion is a loose union (string | Content | Part | Part[] | Content[]).
// ADK's LlmRequest.config.systemInstruction is typed as ContentUnion — narrow it by shape,
// not by relying on a single expected type, since callers may pass any of these forms.
export function extractText(value: ContentUnion | undefined): string | undefined {
  if (!value) return undefined
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map(v => extractText(v as ContentUnion)).filter(Boolean).join('\n') || undefined
  }
  if ('parts' in value && Array.isArray(value.parts)) {
    const text = value.parts.map(partText).join('')
    return text || undefined
  }
  if ('text' in value) {
    return partText(value as Part)
  }
  return undefined
}

export function contentsToMessages(contents: Content[]): Message[] {
  return contents.map(c => ({
    role: c.role === 'model' ? 'assistant' : 'user',
    content: (c.parts ?? []).map(partToMessageText).filter(Boolean).join('\n')
  }))
}

export interface KitanaLlmParams {
  /**
   * Either the bare downstream model ("auto", "claude-sonnet-5", "llama3.2", ...)
   * or the same prefixed with "kitana/" — the prefix form is what LLMRegistry
   * matches when a bare string is passed to LlmAgent (e.g. model: "kitana/auto").
   */
  model: string
  /** Provider failover order. Defaults to Claude -> Codex -> Ollama -> API key. */
  chain?: ProviderName[]
  apiKeys?: RouterConfig['apiKeys']
  /** Provider-specific models used when model is "auto". */
  models?: RouterConfig['models']
  /** Upper limit on reply tokens for the API-key provider (default 8192). */
  maxTokens?: RouterConfig['maxTokens']
  /** Prompt caching on the API-key provider (default true). */
  promptCaching?: RouterConfig['promptCaching']
  /** Thinking depth on the API-key provider (`output_config.effort`; default: the model's). */
  effort?: RouterConfig['effort']
  /** Thinking mode on the API-key provider: `adaptive` or `between_tools` (off; Claude Sonnet 5.5 only). */
  thinking?: RouterConfig['thinking']
}

/**
 * ADK model adapter for Kitana. @google/adk's LLMRegistry only ships Gemini/Vertex
 * and Apigee resolvers (see packages/core detector docs) — there is no built-in
 * OpenAI-compatible/LiteLLM connector in the JS package, so LlmAgent can never reach
 * Kitana's HTTP server via OPENAI_BASE_URL alone. This class plugs directly into
 * @kitana-sdk/core's router instead (no separate `kitana-server` process needed).
 *
 * Usage:
 *   const agent = new LlmAgent({ model: new KitanaLlm({ model: "auto" }), ... })
 * or, once registered (this module registers on import), a bare string:
 *   const agent = new LlmAgent({ model: "kitana/auto", ... })
 */
export class KitanaLlm extends BaseLlm {
  static override readonly supportedModels: Array<string | RegExp> = [/^kitana\/.*/]

  private readonly router: ReturnType<typeof createRouter>
  private readonly downstreamModel: string

  constructor(params: KitanaLlmParams) {
    super({ model: params.model })
    this.downstreamModel = params.model.startsWith(MODEL_PREFIX)
      ? params.model.slice(MODEL_PREFIX.length)
      : params.model
    this.router = createRouter({
      chain: params.chain ?? ['claude', 'codex', 'ollama', 'api-key'],
      apiKeys: params.apiKeys,
      models: params.models,
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
      ...(params.promptCaching !== undefined ? { promptCaching: params.promptCaching } : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
      ...(params.thinking !== undefined ? { thinking: params.thinking } : {})
    })
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    _abortSignal?: AbortSignal
  ): AsyncGenerator<LlmResponse, void> {
    const messages: Message[] = []

    const systemText = extractText(llmRequest.config?.systemInstruction)
    const declarations = Object.values(llmRequest.toolsDict ?? {})
      .map(tool => tool._getDeclaration())
      .filter((declaration): declaration is FunctionDeclaration => declaration !== undefined)
    const toolNames = new Set(
      declarations
        .map(declaration => declaration.name)
        .filter((name): name is string => typeof name === 'string')
    )
    const toolsEnabled = declarations.length > 0
    const combinedSystemText = [
      systemText,
      toolsEnabled ? toolCallingInstructions(declarations) : undefined
    ].filter((value): value is string => Boolean(value)).join('\n\n')

    messages.push(...contentsToMessages(llmRequest.contents))

    const downstreamModel = llmRequest.model?.startsWith(MODEL_PREFIX)
      ? llmRequest.model.slice(MODEL_PREFIX.length)
      : llmRequest.model ?? this.downstreamModel

    // Letting router.complete()/.stream()'s rejection propagate as a thrown exception
    // out of this generator is risky: if ADK's Runner doesn't uniformly convert an
    // unhandled rejection from a custom BaseLlm into an error event, the caller's
    // for-await loop can just end with zero iterations — a silent failure that
    // looks identical to "nothing to say", not an error (observed: intermittent
    // empty output with exit code 0, no stack trace, no error event — see
    // ataztech910/kitana#<workshop-debug>). Catch here and always yield a
    // response — either real content or an explicit error — so callers get at
    // least one event no matter what.
    if (!stream || toolsEnabled) {
      try {
        const response = await this.router.complete({
          messages,
          model: downstreamModel,
          systemPrompt: combinedSystemText || undefined
        })
        const functionCall = toolsEnabled ? parseToolCall(response.content, toolNames) : undefined
        yield {
          content: {
            role: 'model',
            parts: [functionCall ? { functionCall } : { text: response.content }]
          },
          turnComplete: true,
          partial: false,
          usageMetadata: toUsageMetadata(response.usage),
          customMetadata: { kitanaProvider: response.provider }
        }
      } catch (err) {
        yield {
          errorCode: 'KITANA_PROVIDER_FAILED',
          errorMessage: err instanceof Error ? err.message : String(err),
          turnComplete: true,
          partial: false
        }
      }
      return
    }

    // Push-style router.stream(onDelta) is bridged into this pull-style generator
    // via AsyncChannel. Each delta is yielded as its own partial event (mirrors
    // @google/adk's own NonProgressiveStrategy: incremental chunks carry just the
    // new text, not an accumulated snapshot); the router's resolved value carries
    // the full text and is yielded once more as the non-partial, turnComplete event.
    const channel = new AsyncChannel<LlmResponse>()

    this.router
      .stream({
        messages,
        model: downstreamModel,
        systemPrompt: combinedSystemText || undefined
      }, text => {
        channel.push({
          content: { role: 'model', parts: [{ text }] },
          partial: true,
          turnComplete: false
        })
      })
      .then(response => {
        channel.push({
          content: { role: 'model', parts: [{ text: response.content }] },
          partial: false,
          turnComplete: true,
          usageMetadata: toUsageMetadata(response.usage),
          customMetadata: { kitanaProvider: response.provider }
        })
        channel.close()
      })
      .catch(err => channel.fail(err))

    try {
      for await (const chunk of channel) {
        yield chunk
      }
    } catch (err) {
      yield {
        errorCode: 'KITANA_PROVIDER_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err),
        turnComplete: true,
        partial: false
      }
    }
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error(
      'KitanaLlm does not support live/bidi connections (connect()) — only generateContentAsync (text-turn) requests.'
    )
  }
}

LLMRegistry.register(KitanaLlm)
