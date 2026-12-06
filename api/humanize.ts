/**
 * Vercel Serverless Function: POST /api/humanize
 *
 * Same shared-service proxy as netlify/functions/humanize.ts — lets
 * visitors humanize WITHOUT entering their own Anthropic key. The key
 * lives ONLY in the ANTHROPIC_API_KEY environment variable (set in the
 * Vercel dashboard by Magdy — no key value is in code, in logs, or
 * returned to the client). Until that variable is set, the proxy
 * answers 503 PROXY_UNAVAILABLE and only the visitor's own key path
 * works.
 *
 * Reuses the exact engine as the browser path: buildSystemPrompt
 * (T49v2 EN / AR58v2 AR + conditional V1 router) + the fidelity guard
 * in humanizeText, imported from src/lib — the prompt is never
 * retyped here.
 *
 * PIN gate (server-enforced): the shared service is protected by a
 * 4-digit PIN so nobody who finds the link can burn the Anthropic
 * credit. The PIN value lives ONLY in the HUMANIZE_PIN environment
 * variable (set in the Vercel dashboard) — it is never in code, in
 * logs, or returned to the client. The frontend sends the typed PIN
 * in the request body; this function compares it against the env var.
 * If HUMANIZE_PIN is not set, the gate is open (dev mode). The PIN is
 * checked FIRST, before text validation and before any Anthropic call,
 * so a wrong PIN burns zero tokens. `checkPin: true` in the body is a
 * lightweight verification branch: it answers whether the PIN matches
 * without calling Anthropic and without touching usage counters.
 *
 * Spending guard (Anthropic is paid per token — Sonnet 5.5 is $2 input
 * / $10 output per million tokens, thinking billed as output):
 * - max 300 words per request (same as the frontend limit);
 * - max 1,500 words/day per client IP;
 * - max 30,000 Anthropic tokens/day across ALL proxy users, counted
 *   from the API's actual usage figures. A 3,000-token reserve is held
 *   per request before calling Anthropic, so the budget can overshoot
 *   by at most one request's real cost (~5,000 tokens worst case with
 *   a guard regen) — roughly $0.30/day at most.
 * Why 30,000: one full 1,500-word tester session is ~5-7 calls, i.e.
 * roughly 7K-17K tokens depending on prompt size and regens, so 30K
 * allows ~2-4 full sessions a day.
 * Counters persist in Vercel KV (keys below, keyed by UTC day).
 * Client IPs are stored only as a SHA-256 hash, never raw.
 *
 * Vercel differences vs the Netlify twin (behavior is identical):
 * - node:crypto createHash -> Web Crypto subtle.digest (SHA-256).
 * - Netlify Blobs counters -> Vercel KV (@vercel/kv), behind the same
 *   UsageStore interface. @vercel/kv throws at import time when its
 *   env vars are missing, so it is imported dynamically ONLY when
 *   KV_REST_API_URL + KV_REST_API_TOKEN are set; otherwise the
 *   in-memory store is used (local dev only — counters do not persist
 *   across invocations, exactly like the Netlify version's memory
 *   fallback). Create a KV store in the Vercel dashboard and bind it
 *   to this project so the counters persist.
 * - Client IP comes from x-forwarded-for (first entry) / x-real-ip.
 * - No Netlify imports anywhere in this file.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node'
import { countWords, humanizeText, type HumanizeResult } from '../src/lib/anthropic.ts'
import { isArabic, LEVELS, TONES, type Level, type Tone } from '../src/lib/engine.ts'

/** Max words per request — same as the frontend limit. */
const MAX_WORDS_PER_REQUEST = 300
/** Max words per client IP per UTC day (≈ one full session). */
const IP_DAILY_WORD_BUDGET = 1500
/** Max Anthropic tokens across ALL proxy users per UTC day. */
const GLOBAL_DAILY_TOKEN_BUDGET = 30000
/** Tokens held in reserve per request before calling Anthropic. */
const RESERVE_TOKENS_PER_REQUEST = 3000

interface UsageStore {
  get(key: string): Promise<number | null>
  set(key: string, value: number): Promise<void>
}

interface KvClient {
  get(key: string): Promise<number | null>
  set(key: string, value: number): Promise<unknown>
}

class KvUsageStore implements UsageStore {
  private readonly client: KvClient

  constructor(client: KvClient) {
    this.client = client
  }

  async get(key: string): Promise<number | null> {
    const value = await this.client.get(key)
    return typeof value === 'number' ? value : null
  }

  async set(key: string, value: number): Promise<void> {
    await this.client.set(key, value)
  }
}

class MemoryUsageStore implements UsageStore {
  private readonly map = new Map<string, number>()

  async get(key: string): Promise<number | null> {
    return this.map.get(key) ?? null
  }

  async set(key: string, value: number): Promise<void> {
    this.map.set(key, value)
  }
}

const memoryStore = new MemoryUsageStore()

/**
 * Production uses Vercel KV (persists across invocations). KV is used
 * only when its env vars are present — @vercel/kv throws at import
 * time without them, so the import itself is dynamic and guarded.
 * HUMANIZE_USAGE_STORE=memory selects the in-memory store — for local
 * tests and local dev only; never set it in production.
 */
async function createUsageStore(): Promise<UsageStore> {
  if (process.env.HUMANIZE_USAGE_STORE === 'memory') return memoryStore
  if (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN) {
    const { kv } = await import('@vercel/kv')
    return new KvUsageStore({
      get: (key: string) => kv.get<number>(key),
      set: (key: string, value: number) => kv.set(key, value),
    })
  }
  console.error('humanize proxy: KV not configured, using in-memory counters')
  return memoryStore
}

function utcDay(): string {
  return new Date().toISOString().slice(0, 10)
}

async function ipHash(ip: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(ip),
  )
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return hex.slice(0, 16)
}

function clientIp(req: VercelRequest): string {
  const forwarded = req.headers['x-forwarded-for']
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded
  if (typeof first === 'string' && first.trim()) return first.split(',')[0]?.trim() || 'unknown'
  const realIp = req.headers['x-real-ip']
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim()
  return 'unknown'
}

function err(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } }
}

/**
 * Read the request body as JSON. Vercel parses JSON bodies into
 * req.body automatically; the stream fallback covers any case where
 * it does not. Returns undefined when the body is absent or invalid.
 */
async function readJsonBody(req: VercelRequest): Promise<unknown> {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      try {
        return JSON.parse(req.body) as unknown
      } catch {
        return undefined
      }
    }
    return req.body as unknown
  }
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json(err('METHOD_NOT_ALLOWED', 'Use POST.'))
    return
  }
  const parsed = await readJsonBody(req)
  const body = parsed !== null && typeof parsed === 'object' ? parsed : {}
  const { text, tone, level, pin, checkPin } = body as {
    text?: unknown
    tone?: unknown
    level?: unknown
    pin?: unknown
    checkPin?: unknown
  }

  // PIN gate FIRST: before text validation and before any Anthropic
  // call, so a wrong PIN burns zero tokens. The PIN value is never
  // logged and never echoed back — only match / no-match is reported.
  // No HUMANIZE_PIN configured = gate open (dev mode).
  const configuredPin = process.env.HUMANIZE_PIN?.trim()
  const pinMatches =
    configuredPin !== undefined &&
    configuredPin !== '' &&
    typeof pin === 'string' &&
    pin.trim() === configuredPin
  if (checkPin === true) {
    if (pinMatches || !configuredPin) {
      res.status(200).json({ ok: true })
    } else {
      res.status(403).json(err('PIN_REQUIRED', 'A PIN is required to use the shared service.'))
    }
    return
  }
  if (configuredPin && !pinMatches) {
    res.status(403).json(err('PIN_REQUIRED', 'A PIN is required to use the shared service.'))
    return
  }

  if (typeof text !== 'string' || !text.trim()) {
    res.status(400).json(err('BAD_REQUEST', 'Text is required.'))
    return
  }
  const cleanTone: Tone =
    typeof tone === 'string' && (TONES as string[]).includes(tone) ? (tone as Tone) : 'standard'
  const cleanLevel: Level =
    typeof level === 'string' && (LEVELS as string[]).includes(level) ? (level as Level) : 'balanced'

  // Key check first: without it the service is simply not configured.
  // No key details, no stack trace, ever. Trim: a pasted value can
  // carry trailing whitespace, which Anthropic rejects with a 401.
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim()
  if (!apiKey) {
    res.status(503).json(err('PROXY_UNAVAILABLE', 'Shared humanize service is not configured.'))
    return
  }

  const input = text.trim()
  const words = countWords(input)
  if (words > MAX_WORDS_PER_REQUEST) {
    res.status(429).json(err('TOO_LONG', 'Text is longer than 300 words.'))
    return
  }

  const day = utcDay()
  const store = await createUsageStore()
  const globalUsed = (await store.get(`global:${day}`)) ?? 0
  if (globalUsed + RESERVE_TOKENS_PER_REQUEST > GLOBAL_DAILY_TOKEN_BUDGET) {
    res.status(429).json(err('DAILY_LIMIT', 'The shared service ran out of its daily budget.'))
    return
  }
  const ip = clientIp(req)
  const ipKey = `ip:${day}:${await ipHash(ip)}`
  const ipUsed = (await store.get(ipKey)) ?? 0
  if (ipUsed + words > IP_DAILY_WORD_BUDGET) {
    res.status(429).json(err('DAILY_LIMIT', 'The shared service ran out of its daily budget.'))
    return
  }

  let result: HumanizeResult
  try {
    result = await humanizeText(apiKey, input, cleanTone, cleanLevel, isArabic(input))
  } catch (e) {
    // Never forward the provider's error body — it can leak details.
    // Log only the HTTP status: 401 = key rejected, 404 = no access to
    // the model, none = the request never got an answer (network). The
    // status is attached by callAnthropic; the message itself is never
    // logged because it can contain key material.
    const status = (e as { status?: unknown } | null)?.status
    console.error(
      'humanize proxy: Anthropic call failed',
      typeof status === 'number' ? `status=${status}` : 'status=none',
    )
    res.status(502).json(err('PROXY_UNAVAILABLE', 'Shared humanize service is unavailable right now.'))
    return
  }
  try {
    // Charge only for delivered work, using the API's real usage figures.
    await store.set(ipKey, ipUsed + words)
    await store.set(`global:${day}`, globalUsed + result.usageTokens)
  } catch {
    console.error('humanize proxy: usage counter write failed')
    res.status(502).json(err('PROXY_UNAVAILABLE', 'Shared humanize service is unavailable right now.'))
    return
  }
  res.status(200).json({ text: result.text, regenerated: result.regenerated })
}
