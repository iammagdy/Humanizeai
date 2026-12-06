/**
 * API-key storage. The key is the user's own Anthropic key, entered in
 * Settings. It lives in localStorage ONLY — never committed, never sent
 * anywhere except to api.anthropic.com.
 *
 * The storage key changed on the Claude swap (2026-12-06): an old
 * `humanizeai-openai-key` is deliberately NOT read, so an OpenAI key
 * can never be sent to Anthropic.
 */

const KEY = 'humanizeai-anthropic-key'

export function getApiKey(): string {
  try {
    return localStorage.getItem(KEY) ?? ''
  } catch {
    return ''
  }
}

export function setApiKey(key: string): void {
  try {
    if (key.trim()) localStorage.setItem(KEY, key.trim())
    else localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
}

export function clearApiKey(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
}

export const ANTHROPIC_KEY_URL = 'https://platform.claude.com/settings/keys'
