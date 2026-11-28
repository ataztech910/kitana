export type ProviderName = 'claude' | 'codex' | 'ollama' | 'api-key'

export interface Message {
  role: string
  content: string
}

export interface CompleteRequest {
  messages: Message[]
  model?: string
  systemPrompt?: string
}

export interface CompleteResponse {
  content: string
  model: string
  provider: ProviderName
  usage: Usage
}

export interface Usage {
  /** All input tokens of the call, including those read from or written to the prompt cache. */
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Input tokens served from the prompt cache (part of promptTokens). */
  cacheReadTokens?: number
  /** Input tokens written to the prompt cache (part of promptTokens). */
  cacheWriteTokens?: number
  /** Cost reported by the provider itself (the Claude CLI does), in USD. */
  costUsd?: number
}

export interface ClaudeDetectResult {
  available: boolean
  path?: string
  version?: string
  auth: {
    loggedIn: boolean
    subscriptionType: 'max' | 'enterprise' | 'pro' | 'team' | null
    email?: string
  }
}

export interface OllamaDetectResult {
  available: boolean
  running: boolean
  models: string[]
}

export interface CodexDetectResult {
  available: boolean
  version?: string
  auth: {
    loggedIn: boolean
    mode: 'chatgpt' | 'api-key' | 'unknown' | null
  }
}

export interface DetectResult {
  providers: {
    claude: ClaudeDetectResult
    codex: CodexDetectResult
    ollama: OllamaDetectResult
    openai: { available: boolean }
    gemini: { available: boolean }
  }
  httpServers: {
    ollama: { running: boolean; url: string }
    lmstudio: { running: boolean }
  }
}
