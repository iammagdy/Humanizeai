import { buildSystemPrompt, type Level, type Tone } from './engine.ts'

/**
 * Anthropic client — direct browser calls, no backend, no proxy.
 * Model: Claude Sonnet 5.5 (claude-sonnet-5-5, chosen by Magdy 2026-12-06
 * after the gate reached 13/17; replaced gpt-6-luna).
 * Temperature 1.0, max_tokens 4096 — the budget the gate rounds used:
 * Claude spends part of it on internal thinking first, so 1024 came
 * back empty on 18/34 calls while 4096 returned real text on 20/20.
 * The API key is supplied by the user in Settings and is sent ONLY to
 * api.anthropic.com — never anywhere else.
 *
 * Browser note: Anthropic accepts a direct browser (CORS) request only
 * with the `anthropic-dangerous-direct-browser-access: true` header
 * (verified live: preflight without it returns 400 "Disallowed CORS
 * origin"; with it, `access-control-allow-origin: *`). That header is
 * Anthropic's own opt-in for bring-your-own-key apps, which is exactly
 * this architecture — the visitor's own key, stored only in their
 * browser, never on our servers.
 */

const MODEL = 'claude-sonnet-5-5'
const ENDPOINT = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'
const MAX_TOKENS = 4096
/** Retry delays after a 429/5xx or a network failure (3 retries max). */
const RETRY_DELAYS_MS = [2000, 8000, 30000]

export interface HumanizeResult {
  text: string
  /** True when the fidelity guard regenerated once and kept the longer output. */
  regenerated: boolean
  /**
   * Actual Anthropic tokens spent on this request (both calls when the
   * guard regenerated). The proxy uses it for the global daily budget.
   * 0 when unknown (proxy path — the server already accounted for it).
   */
  usageTokens: number
}

function extractText(data: unknown): string {
  const d = data as {
    content?: Array<{ type?: string; text?: string }>
    error?: { message?: string; type?: string }
  }
  if (d?.error) {
    throw new Error(d.error.message ?? 'Anthropic API error')
  }
  const blocks = d?.content ?? []
  return blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}

function sleep(ms: number): Promise<void> {
  // globalThis (not window) so this module also runs in Node — the
  // Netlify proxy function imports it.
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms))
}

async function callAnthropic(
  apiKey: string,
  systemPrompt: string,
  input: string,
): Promise<{ text: string; usageTokens: number }> {
  let lastError: Error | null = null
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    let res: Response
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: MAX_TOKENS,
          temperature: 1.0,
          system: systemPrompt,
          messages: [{ role: 'user', content: input }],
        }),
      })
    } catch {
      lastError = new Error('تعذّر الاتصال بخدمة Claude. تأكد من الإنترنت وحاول تاني.')
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt])
        continue
      }
      throw lastError
    }
    if (res.ok) {
      let data: unknown
      try {
        data = await res.json()
      } catch {
        throw new Error('وصل رد غير مفهوم من Claude. حاول تاني.')
      }
      const usage = data as { usage?: { input_tokens?: number; output_tokens?: number } }
      const usageTokens =
        (typeof usage?.usage?.input_tokens === 'number' ? usage.usage.input_tokens : 0) +
        (typeof usage?.usage?.output_tokens === 'number' ? usage.usage.output_tokens : 0)
      return { text: extractText(data), usageTokens }
    }
    // Retryable: rate limit or server error.
    if ((res.status === 429 || res.status >= 500) && attempt < RETRY_DELAYS_MS.length) {
      await sleep(RETRY_DELAYS_MS[attempt])
      continue
    }
    let message = `Anthropic request failed (${res.status})`
    try {
      const data = await res.json()
      const err = (data as { error?: { message?: string } })?.error?.message
      if (err) message = err
    } catch {
      /* keep the status-based message */
    }
    // Attach the HTTP status (never the message — the provider's message
    // can contain key material). The Netlify proxy logs the status only,
    // so a 401 (key rejected) can be told apart from a 404 (no access
    // to the model) or a network failure (no status at all).
    const error = new Error(message) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  throw lastError ?? new Error('Anthropic request failed')
}

/**
 * Deterministic punctuation cleanup. The model sometimes overshoots the
 * "keep every comma" instruction and emits doubled marks (observed live:
 * "،،" twice in one Arabic output). Collapse any run of the same mark to
 * one — but preserve "..." (ellipsis). v6.4: also collapse mixed runs of
 * periods/commas (".،" / "،.") to the LAST mark of the run.
 */
export function normalizePunctuation(text: string): string {
  const ELLIPSIS = '__HUMANIZEAI_ELLIPSIS_9f3a7c__'
  return text
    .replace(/\.\.\./g, ELLIPSIS)
    .replace(/،(\s*،)+/g, '،')
    .replace(/,(\s*,)+/g, ',')
    .replace(/؟(\s*؟)+/g, '؟')
    .replace(/!(\s*!)+/g, '!')
    // v6.4: mixed period/comma runs -> last mark of the run.
    .replace(/([.،,])(\s*[.،,])+/g, (run) => run.trim().slice(-1))
    .replace(/\.{2,}/g, '.')
    .replaceAll(ELLIPSIS, '...')
}

export function countWords(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean)
  return text.trim() === '' ? 0 : words.length
}

/**
 * Humanize one text. Fidelity guard: v6 sometimes compresses hard
 * (one test lost 48% of words; the live comparison showed Arabic
 * 36 -> 24 words). If the output has fewer than 60% of the input's
 * words, regenerate once with the same prompt and keep the longer
 * of the two outputs. Arabic compresses harder, so for Arabic text
 * the bar is 80% instead of 60%.
 */
export async function humanizeText(
  apiKey: string,
  input: string,
  tone: Tone,
  level: Level,
  arabic: boolean,
): Promise<HumanizeResult> {
  const inWords = countWords(input)
  const systemPrompt = buildSystemPrompt(tone, level, arabic, input)
  const first = await callAnthropic(apiKey, systemPrompt, input)
  const threshold = arabic ? 80 : 60
  let result: HumanizeResult
  if (countWords(first.text) * 100 >= inWords * threshold) {
    result = { text: first.text, regenerated: false, usageTokens: first.usageTokens }
  } else {
    const second = await callAnthropic(apiKey, systemPrompt, input)
    const kept = countWords(second.text) >= countWords(first.text) ? second.text : first.text
    result = { text: kept, regenerated: true, usageTokens: first.usageTokens + second.usageTokens }
  }
  // Deterministic cleanup of doubled punctuation (e.g. "،،" from the
  // exact-count instruction) before the empty check.
  result = {
    text: normalizePunctuation(result.text),
    regenerated: result.regenerated,
    usageTokens: result.usageTokens,
  }
  // An empty final output must never silently wipe a previous result:
  // surface it as an error so the old output stays on screen.
  if (!result.text.trim()) {
    throw new Error('Claude رجّع رد فاضي. جرّب تاني.')
  }
  return result
}

// ---------------------------------------------------------------------------
// Shared-service proxy. Used only when the user has NO key saved in
// Settings — visitors can humanize without entering a key. With a key
// saved, the direct path above is used unchanged.
// ---------------------------------------------------------------------------

/**
 * Proxy path, per host: Vercel serves the same proxy at /api/humanize;
 * Netlify (and local dev) at /.netlify/functions/humanize. The host is
 * read at request time so the same build works on both hosts.
 */
function proxyEndpoint(): string {
  const loc = (globalThis as { location?: { hostname?: unknown } }).location
  if (typeof loc?.hostname === 'string' && loc.hostname.endsWith('.vercel.app')) {
    return '/api/humanize'
  }
  return '/.netlify/functions/humanize'
}

export type ProxyErrorCode = 'PROXY_LIMIT' | 'PROXY_UNAVAILABLE' | 'PIN_REQUIRED'

/** Error carrying a machine-readable proxy code (App maps it to UI text). */
export function proxyError(code: ProxyErrorCode): Error {
  const err = new Error(code)
  ;(err as Error & { code?: ProxyErrorCode }).code = code
  return err
}

export function getProxyErrorCode(e: unknown): ProxyErrorCode | undefined {
  const code = (e as { code?: unknown } | null)?.code
  return code === 'PROXY_LIMIT' || code === 'PROXY_UNAVAILABLE' || code === 'PIN_REQUIRED'
    ? code
    : undefined
}

/**
 * Humanize through the shared proxy. The server applies the same prompt
 * and fidelity guard, so the result shape matches the direct path.
 * `pin` is the visitor's stored PIN ('' when none): the server checks
 * it against HUMANIZE_PIN first and answers 403 PIN_REQUIRED on a
 * mismatch, before any Anthropic call.
 */
export async function humanizeViaProxy(
  input: string,
  tone: Tone,
  level: Level,
  arabic: boolean,
  pin = '',
): Promise<HumanizeResult> {
  let res: Response
  try {
    res = await fetch(proxyEndpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input, tone, level, arabic, pin }),
    })
  } catch {
    throw proxyError('PROXY_UNAVAILABLE')
  }
  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw proxyError('PROXY_UNAVAILABLE')
  }
  if (!res.ok) {
    const code = (data as { error?: { code?: string } })?.error?.code
    if (code === 'PIN_REQUIRED') throw proxyError('PIN_REQUIRED')
    throw proxyError(code === 'DAILY_LIMIT' ? 'PROXY_LIMIT' : 'PROXY_UNAVAILABLE')
  }
  const d = data as { text?: unknown; regenerated?: unknown }
  if (typeof d.text !== 'string' || !d.text.trim()) {
    throw proxyError('PROXY_UNAVAILABLE')
  }
  return { text: d.text, regenerated: d.regenerated === true, usageTokens: 0 }
}

/**
 * Verify a PIN against the server without spending anything: the
 * function answers from its `checkPin` branch (no Anthropic call, no
 * usage counters). Returns true when the PIN matches — or when no PIN
 * is configured on the server (dev mode, gate open).
 *
 * Fail-open on purpose, and only for this UX check: if the endpoint
 * is unreachable (local dev / preview, where the function does not
 * exist) or answers anything other than 403, the UI unlocks — the
 * server still enforces the PIN on every humanize call, so a wrong
 * PIN can never reach Anthropic through the proxy. Only a 403
 * PIN_REQUIRED means "a PIN is configured and this one is wrong".
 */
export async function checkPin(pin: string): Promise<boolean> {
  let res: Response
  try {
    res = await fetch(proxyEndpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkPin: true, pin }),
    })
  } catch {
    return true
  }
  if (res.status === 403) return false
  if (!res.ok) return true
  try {
    const data = await res.json()
    return (data as { ok?: unknown })?.ok === true
  } catch {
    return true
  }
}
