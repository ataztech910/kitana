import { describe, it, expect, beforeEach, vi } from 'vitest'

// What reaches the Anthropic SDK, without a network call.
const create = vi.fn()
const stream = vi.fn()
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create, stream }
  }
}))

import { callAnthropicApi, streamAnthropicApi, DEFAULT_MAX_TOKENS } from './apiKey'

const reply = (over: Record<string, unknown> = {}) => ({
  model: 'claude-test',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'ok' }],
  usage: { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500 },
  ...over
})

const messages = [
  { role: 'user', content: 'first' },
  { role: 'assistant', content: 'answer' },
  { role: 'user', content: 'newest' }
]

describe('Anthropic API provider', () => {
  beforeEach(() => {
    create.mockReset()
    stream.mockReset()
  })

  it('asks for up to 8192 reply tokens by default instead of 1024', async () => {
    create.mockResolvedValueOnce(reply())
    await callAnthropicApi(messages, undefined, 'key', 'system')
    expect(DEFAULT_MAX_TOKENS).toBe(8192)
    expect(create.mock.calls[0][0].max_tokens).toBe(8192)
  })

  it('uses the configured maxTokens', async () => {
    create.mockResolvedValueOnce(reply())
    await callAnthropicApi(messages, 'claude-x', 'key', undefined, { maxTokens: 2048 })
    expect(create.mock.calls[0][0]).toMatchObject({ model: 'claude-x', max_tokens: 2048 })
  })

  it('marks the system prompt and the newest message as cacheable by default', async () => {
    create.mockResolvedValueOnce(reply())
    await callAnthropicApi(messages, undefined, 'key', 'system prompt')
    const params = create.mock.calls[0][0]
    expect(params.system).toEqual([{ type: 'text', text: 'system prompt', cache_control: { type: 'ephemeral' } }])
    expect(params.messages[0]).toEqual({ role: 'user', content: 'first' })
    expect(params.messages[1]).toEqual({ role: 'assistant', content: 'answer' })
    expect(params.messages[2]).toEqual({ role: 'user', content: [{ type: 'text', text: 'newest', cache_control: { type: 'ephemeral' } }] })
  })

  it('sends plain text without cache marks when promptCaching is false', async () => {
    create.mockResolvedValueOnce(reply())
    await callAnthropicApi(messages, undefined, 'key', 'system prompt', { promptCaching: false })
    const params = create.mock.calls[0][0]
    expect(params.system).toBe('system prompt')
    expect(JSON.stringify(params.messages)).not.toContain('cache_control')
  })

  it('leaves thinking and effort to the model unless set', async () => {
    create.mockResolvedValueOnce(reply())
    await callAnthropicApi(messages, undefined, 'key')
    const params = create.mock.calls[0][0]
    expect(params).not.toHaveProperty('thinking')
    expect(params).not.toHaveProperty('output_config')
  })

  it('sends effort and thinking when set', async () => {
    create.mockResolvedValueOnce(reply())
    await callAnthropicApi(messages, 'claude-sonnet-5-5', 'key', undefined, { effort: 'low', thinking: 'between_tools' })
    expect(create.mock.calls[0][0]).toMatchObject({ output_config: { effort: 'low' }, thinking: { type: 'between_tools' } })
    create.mockResolvedValueOnce(reply())
    await callAnthropicApi(messages, 'claude-sonnet-5-5', 'key', undefined, { thinking: 'adaptive' })
    expect(create.mock.calls[1][0].thinking).toEqual({ type: 'adaptive' })
    expect(create.mock.calls[1][0]).not.toHaveProperty('output_config')
  })

  it('counts cached input in promptTokens and reports it separately', async () => {
    create.mockResolvedValueOnce(reply())
    const res = await callAnthropicApi(messages, undefined, 'key')
    expect(res.usage).toEqual({
      promptTokens: 3540, completionTokens: 7, totalTokens: 3547, cacheReadTokens: 3000, cacheWriteTokens: 500
    })
  })

  it('warns when a reply is cut off at max_tokens', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    create.mockResolvedValueOnce(reply({ stop_reason: 'max_tokens' }))
    await callAnthropicApi(messages, undefined, 'key')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('max_tokens'))
    warn.mockRestore()
  })

  it('streams with the same request and usage', async () => {
    const onDelta = vi.fn()
    stream.mockReturnValueOnce({
      on: (event: string, fn: (t: string) => void) => { if (event === 'text') fn('o'); fn('k') },
      finalMessage: async () => reply()
    })
    const res = await streamAnthropicApi(messages, undefined, 'key', onDelta, 'system', { maxTokens: 3000 })
    expect(stream.mock.calls[0][0]).toMatchObject({ max_tokens: 3000, system: [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }] })
    expect(onDelta).toHaveBeenCalled()
    expect(res.content).toBe('ok')
    expect(res.usage.cacheReadTokens).toBe(3000)
  })

  it('still refuses to run without a key', async () => {
    await expect(callAnthropicApi(messages, undefined, undefined)).rejects.toThrow('No Anthropic API key')
  })
})
