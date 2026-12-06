/**
 * PIN storage. The 4-digit PIN the visitor typed to pass the lock
 * screen is kept in localStorage ONLY, so they are not asked again on
 * every visit. It is sent with every shared-service (proxy) request;
 * the server compares it against HUMANIZE_PIN and rejects mismatches
 * with 403 PIN_REQUIRED. The PIN is never the server's secret itself
 * — the real value lives only in the Netlify env var, never in code.
 */

const KEY = 'humanizeai-pin'

export function getPin(): string {
  try {
    return localStorage.getItem(KEY) ?? ''
  } catch {
    return ''
  }
}

export function setPin(pin: string): void {
  try {
    if (pin.trim()) localStorage.setItem(KEY, pin.trim())
    else localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
}

export function clearPin(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
}
