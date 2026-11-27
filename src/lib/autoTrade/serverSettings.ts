import { DEFAULT_RECOVERY_SETTINGS, type RecoverySettings } from './recovery'

export type ServerAutoSettings = RecoverySettings & {
  protocolVersion: 3
  contractType: 'RISE_FALL'
  strategyId: 'C5_REACTOR'
  appId: string
  token: string
  accountId: string
  stake: number
  useFullStake: false
  barrierAbs: number
  duration: number
  durationUnit: 's' | 'm' | 'h' | 'd'
  cooldownSec: number
  cooldownUntil: number
  currency: string
  symbol: string
  autoEnabled: boolean
}

export const DEFAULT_SERVER_AUTO_SETTINGS: ServerAutoSettings = {
  ...DEFAULT_RECOVERY_SETTINGS,
  protocolVersion: 3, contractType: 'RISE_FALL', strategyId: 'C5_REACTOR',
  appId: '', token: '', accountId: '', stake: 0.35, useFullStake: false, barrierAbs: 0,
  duration: 9, durationUnit: 'm', cooldownSec: 0, cooldownUntil: 0,
  currency: 'USD', symbol: 'R_100', autoEnabled: false,
}

export function sanitizeServerAutoSettings(
  raw: Partial<ServerAutoSettings> | null | undefined,
  defaults: ServerAutoSettings = DEFAULT_SERVER_AUTO_SETTINGS,
): ServerAutoSettings {
  const p = raw ?? {}
  const migrated = p.protocolVersion === 3 && p.contractType === 'RISE_FALL'
  const amount = (value: unknown, fallback: number) => typeof value === 'number'
    && Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : fallback
  const baseStake = migrated ? Math.max(0.35, amount(p.baseStake ?? p.stake, defaults.baseStake)) : defaults.baseStake
  return {
    ...defaults,
    appId: typeof p.appId === 'string' ? p.appId.trim() : defaults.appId,
    token: typeof p.token === 'string' ? p.token.trim() : defaults.token,
    accountId: typeof p.accountId === 'string' ? p.accountId.trim() : defaults.accountId,
    baseStake, stake: baseStake, useFullStake: false, barrierAbs: 0,
    targetProfit: migrated ? amount(p.targetProfit, defaults.targetProfit) : defaults.targetProfit,
    minNetReturn: migrated && typeof p.minNetReturn === 'number' && Number.isFinite(p.minNetReturn)
      && p.minNetReturn > 0 ? p.minNetReturn : defaults.minNetReturn,
    maxConsecutiveLosses: migrated && Number.isInteger(p.maxConsecutiveLosses)
      && p.maxConsecutiveLosses! > 0 && p.maxConsecutiveLosses! <= 6 ? p.maxConsecutiveLosses! : 6,
    duration: migrated && Number.isInteger(p.duration) && p.duration! > 0 ? p.duration! : defaults.duration,
    durationUnit: migrated && (p.durationUnit === 's' || p.durationUnit === 'h' || p.durationUnit === 'd') ? p.durationUnit : 'm',
    cooldownSec: migrated && Number.isFinite(p.cooldownSec) && p.cooldownSec! >= 0 ? Math.floor(p.cooldownSec!) : 0,
    cooldownUntil: migrated && Number.isFinite(p.cooldownUntil) && p.cooldownUntil! > Date.now() ? p.cooldownUntil! : 0,
    currency: typeof p.currency === 'string' && p.currency ? p.currency : defaults.currency,
    symbol: 'R_100',
    autoEnabled: migrated && p.autoEnabled === true,
  }
}

export function credentialsReady(s: ServerAutoSettings): boolean {
  return !!(s.appId && s.token && s.accountId)
}

export function publicServerAutoSettings(s: ServerAutoSettings) {
  return { ...s, token: '', tokenSet: !!s.token }
}
