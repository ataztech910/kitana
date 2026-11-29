import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { Message, Usage } from '../types'

export interface ApiKeyResponse {
  content: string
  model: string
  usage: Usage
}

export interface AnthropicOptions {
  /** Upper limit on reply tokens. Default 8192. */
  maxTokens?: number
  /**
   * Mark the system prompt and the conversation so far as cacheable. An agent
   * turn makes several calls that resend the same prefix; cached input costs a
   * tenth of fresh input. Default true.
   */
  promptCaching?: boolean
  /**
   * How much the model thinks (`output_config.effort`). Unset: the model's
   * default (`high` on Claude Sonnet 5.5). Lower is faster and cheaper.
   */
  effort?: AnthropicEffort
  /**
   * `adaptive`: the model decides when and how long to think (the default on
   * current models). `between_tools`: no extended thinking (Claude Sonnet 5.5
   * only; effort `high` or below; other models reject it). Unset: the model's
   * default.
   */
  thinking?: AnthropicThinking
}

export type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type AnthropicThinking = 'adaptive' | 'between_tools'

export const DEFAULT_MAX_TOKENS = 8192
const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6'

function anthropicParams(
  messages: Message[],
  model: string | undefined,
  systemPrompt: string | undefined,
  options: AnthropicOptions
): Anthropic.MessageCreateParamsNonStreaming {
  const caching = options.promptCaching !== false
  const cache = caching ? { cache_control: { type: 'ephemeral' as const } } : {}
  const turns = messages.map(m => ({
    role: m.role === 'assistant' ? 'assistant' as const : 'user' as const,
    content: m.content
  }))
  const last = turns.length - 1
  return {
    model: model && model !== 'auto' ? model : DEFAULT_ANTHROPIC_MODEL,
    max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    ...(options.effort ? { output_config: { effort: options.effort } } : {}),
    // The SDK's types do not list between_tools yet; the API accepts it.
    ...(options.thinking ? { thinking: { type: options.thinking } as unknown as Anthropic.ThinkingConfigParam } : {}),
    ...(systemPrompt ? { system: caching ? [{ type: 'text' as const, text: systemPrompt, ...cache }] : systemPrompt } : {}),
    // The breakpoint on the newest message caches everything before it too.
    messages: turns.map((t, i) => (i === last && caching
      ? { role: t.role, content: [{ type: 'text' as const, text: t.content, ...cache }] }
      : t))
  }
}

export function anthropicUsage(u: Anthropic.Usage): Usage {
  const cacheRead = u.cache_read_input_tokens ?? 0
  const cacheWrite = u.cache_creation_input_tokens ?? 0
  const promptTokens = u.input_tokens + cacheRead + cacheWrite
  return {
    promptTokens,
    completionTokens: u.output_tokens,
    totalTokens: promptTokens + u.output_tokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite
  }
}

function textOf(message: Anthropic.Message): string {
  if (message.stop_reason === 'max_tokens') {
    console.warn(`[kitana] reply cut off at max_tokens (${message.usage.output_tokens} tokens); raise RouterConfig.maxTokens`)
  }
  return message.content
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('')
}

export async function callAnthropicApi(
  messages: Message[],
  model: string | undefined,
  apiKey: string | undefined,
  systemPrompt?: string,
  options: AnthropicOptions = {}
): Promise<ApiKeyResponse> {
  if (!apiKey) {
    throw new Error('No Anthropic API key configured (router config apiKeys.anthropic / ANTHROPIC_API_KEY)')
  }

  const client = new Anthropic({ apiKey })
  const response = await client.messages.create(anthropicParams(messages, model, systemPrompt, options))
  return { content: textOf(response), model: response.model, usage: anthropicUsage(response.usage) }
}

export async function streamAnthropicApi(
  messages: Message[],
  model: string | undefined,
  apiKey: string | undefined,
  onDelta: (text: string) => void,
  systemPrompt?: string,
  options: AnthropicOptions = {}
): Promise<ApiKeyResponse> {
  if (!apiKey) {
    throw new Error('No Anthropic API key configured (router config apiKeys.anthropic / ANTHROPIC_API_KEY)')
  }

  const client = new Anthropic({ apiKey })
  const stream = client.messages.stream(anthropicParams(messages, model, systemPrompt, options))
  stream.on('text', onDelta)
  const message = await stream.finalMessage()
  return { content: textOf(message), model: message.model, usage: anthropicUsage(message.usage) }
}

export async function callOpenAiApi(
  messages: Message[],
  model: string | undefined,
  apiKey: string | undefined,
  systemPrompt?: string
): Promise<ApiKeyResponse> {
  if (!apiKey) {
    throw new Error('No OpenAI API key configured (router config apiKeys.openai / OPENAI_API_KEY)')
  }

  const client = new OpenAI({ apiKey })
  const resolvedModel = model && model !== 'auto' ? model : 'gpt-4o-mini'

  const chatMessages = messages.map(m => ({
    role: m.role === 'assistant' ? 'assistant' as const : 'user' as const,
    content: m.content
  }))

  const response = await client.chat.completions.create({
    model: resolvedModel,
    messages: systemPrompt
      ? [{ role: 'system' as const, content: systemPrompt }, ...chatMessages]
      : chatMessages
  })

  const content = response.choices[0]?.message?.content ?? ''

  return {
    content,
    model: response.model,
    usage: {
      promptTokens: response.usage?.prompt_tokens ?? 0,
      completionTokens: response.usage?.completion_tokens ?? 0,
      totalTokens: response.usage?.total_tokens ?? 0
    }
  }
}

export async function streamOpenAiApi(
  messages: Message[],
  model: string | undefined,
  apiKey: string | undefined,
  onDelta: (text: string) => void,
  systemPrompt?: string
): Promise<ApiKeyResponse> {
  if (!apiKey) {
    throw new Error('No OpenAI API key configured (router config apiKeys.openai / OPENAI_API_KEY)')
  }

  const client = new OpenAI({ apiKey })
  const resolvedModel = model && model !== 'auto' ? model : 'gpt-4o-mini'

  const chatMessages = messages.map(m => ({
    role: m.role === 'assistant' ? 'assistant' as const : 'user' as const,
    content: m.content
  }))

  const stream = await client.chat.completions.create({
    model: resolvedModel,
    messages: systemPrompt
      ? [{ role: 'system' as const, content: systemPrompt }, ...chatMessages]
      : chatMessages,
    stream: true,
    stream_options: { include_usage: true }
  })

  let content = ''
  let resolvedResponseModel = resolvedModel
  let usage: ApiKeyResponse['usage'] = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

  for await (const chunk of stream) {
    resolvedResponseModel = chunk.model ?? resolvedResponseModel
    const delta = chunk.choices[0]?.delta?.content
    if (delta) {
      content += delta
      onDelta(delta)
    }
    if (chunk.usage) {
      usage = {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
        totalTokens: chunk.usage.total_tokens
      }
    }
  }

  return { content, model: resolvedResponseModel, usage }
}
