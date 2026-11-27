/**
 * Browser client for the VPS always-on Auto trade worker.
 * On deploy, VITE_AUTO_API_URL=/auto-api (same-origin nginx proxy).
 * All status/control calls require VITE_AUTO_API_TOKEN.
 */
import { autoApiAuthHeaders, getAutoApiToken } from './autoApiAuth'
import type { RecoveryState } from './recovery'

function normalizeBase(raw: string | undefined): string {
  const v = (raw ?? '/auto-api').trim().replace(/\/$/, '')
  return v || '/auto-api'
}

export const AUTO_API_BASE = normalizeBase(
  import.meta.env.VITE_AUTO_API_URL as string | undefined,
)

export type VpsAutoStatus = {
  protocolVersion?: number
  accountId?: string
  recoveryState?: RecoveryState
  ok: boolean
  worker?: string
  symbol?: string
  feedHealthy?: boolean
  tradeStatus?: string
  autoEnabled?: boolean
  credentialsReady?: boolean
  cooldownLeftSec?: number
  lastError?: string | null
  lastSignal?: {
    side: string
    candleTime: number
    source: string
    at: number
    expiresAt: number
  } | null
  settings?: Record<string, unknown>
  log?: Array<{
    id: string
    at: number
    signal: string
    barrier: string
    ok: boolean
    message: string
    contractId?: number | null
  }>
  candleCount?: number
  note?: string
  error?: string
}

export async function fetchVpsAutoStatus(signal?: AbortSignal): Promise<VpsAutoStatus | null> {
  try {
    const res = await fetch(`${AUTO_API_BASE}/status`, {
      signal: signal ?? AbortSignal.timeout(8_000),
      headers: autoApiAuthHeaders(false),
    })
    if (!res.ok) return null
    const data = await res.json() as VpsAutoStatus
    return data.ok === true && data.worker === 'autotrade' ? data : null
  } catch {
    return null
  }
}

/** Public liveness only — no secrets. Does not prove control auth. */
export async function fetchVpsAutoHealth(signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(`${AUTO_API_BASE}/health`, { signal: signal ?? AbortSignal.timeout(8_000) })
    if (!res.ok) return false
    // A development server can return index.html with HTTP 200 for this path.
    const data = await res.json() as { ok?: boolean }
    return data.ok === true
  } catch {
    return false
  }
}

export async function postVpsAutoControl(
  path: string,
  body?: Record<string, unknown>,
): Promise<VpsAutoStatus> {
  if (!getAutoApiToken()) {
    throw new Error('VITE_AUTO_API_TOKEN missing — cannot control VPS Auto')
  }
  const res = await fetch(`${AUTO_API_BASE}${path}`, {
    method: 'POST',
    signal: AbortSignal.timeout(45_000),
    headers: autoApiAuthHeaders(true),
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json() as VpsAutoStatus
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
  return json
}

export type BrowserTradeSettingsPayload = {
  appId: string
  token: string
  accountId: string
  stake: number
  useFullStake?: boolean
  barrierAbs?: number
  protocolVersion?: number
  contractType?: 'RISE_FALL'
  strategyId?: 'C5_REACTOR'
  baseStake?: number
  targetProfit?: number
  minNetReturn?: number
  maxConsecutiveLosses?: number
  recoveryState?: RecoveryState
  symbol?: string
  duration: number
  durationUnit: string
  cooldownSec: number
  cooldownUntil?: number
  currency: string
}

/**
 * One Auto switch: push browser settings and enable/disable the VPS worker.
 * Returns null only when public liveness cannot be verified. Control failures
 * throw so callers retain VPS ownership after an ambiguous response.
 */
export async function syncBrowserAutoToVps(
  on: boolean,
  settings: BrowserTradeSettingsPayload,
): Promise<VpsAutoStatus | null> {
  const healthy = await fetchVpsAutoHealth()
  if (!healthy) return null
  if (!getAutoApiToken()) throw new Error('VPS worker is reachable but its control token is missing')
  if (!on) return postVpsAutoControl('/control/disable')
  const current = await fetchVpsAutoStatus()
  if (current?.protocolVersion !== 3) {
    throw new Error('Deploy the Rise/Fall worker before enabling Auto')
  }
  await postVpsAutoControl('/control/settings', { ...settings, autoEnabled: false })
  return postVpsAutoControl('/control/enable')
}
