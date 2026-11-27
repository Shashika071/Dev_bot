export type RecoverySettings = {
  baseStake: number
  targetProfit: number
  minNetReturn: number
  maxConsecutiveLosses: number
}

export const DEFAULT_RECOVERY_SETTINGS: RecoverySettings = {
  baseStake: 0.35,
  targetProfit: 0.30,
  minNetReturn: 0.86,
  maxConsecutiveLosses: 6,
}

export type RecoveryPending = {
  attemptId: string
  contractId: number | null
  stake: number
  startedAt: number
  side?: 'RISE' | 'FALL'
  symbol?: string
  contractType?: 'CALL' | 'PUT'
  duration?: number
  durationUnit?: 's' | 'm' | 'h' | 'd'
  currency?: string
  source?: 'auto' | 'manual'
}

export type RecoveryState = {
  version: 1
  accountId: string
  cumulativeLosses: number
  consecutiveLosses: number
  pending: RecoveryPending | null
  settledContractIds: number[]
  haltReason: string | null
}

const MONEY_TOLERANCE = 1e-8

function cents(amount: number): number {
  const result = Math.round(amount * 100)
  if (!Number.isFinite(amount) || !Number.isSafeInteger(result)
    || Math.abs(result / 100 - amount) > MONEY_TOLERANCE) {
    throw new Error('Recovery amounts must be finite whole cents')
  }
  return result
}

function validContractId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validateSettings(settings: RecoverySettings): void {
  if (cents(settings.baseStake) <= 0 || cents(settings.targetProfit) <= 0
    || !Number.isFinite(settings.minNetReturn) || settings.minNetReturn <= 0
    || !Number.isSafeInteger(settings.maxConsecutiveLosses) || settings.maxConsecutiveLosses <= 0
    || settings.maxConsecutiveLosses > 6) {
    throw new Error('Invalid recovery settings')
  }
}

export function createRecoveryState(accountId = ''): RecoveryState {
  return {
    version: 1,
    accountId,
    cumulativeLosses: 0,
    consecutiveLosses: 0,
    pending: null,
    settledContractIds: [],
    haltReason: null,
  }
}

/** Invalid saved data blocks purchases instead of discarding an outstanding debt or buy. */
export function normalizeRecoveryState(raw: unknown, accountId = ''): RecoveryState {
  if (raw == null) return createRecoveryState(accountId)
  const invalid = (): RecoveryState => ({
    ...createRecoveryState(accountId),
    haltReason: 'Saved recovery state is invalid. Reconcile the account before resetting.',
  })
  if (typeof raw !== 'object' || Array.isArray(raw)) return invalid()
  const value = raw as Partial<RecoveryState>
  try {
    if (value.version !== 1 || typeof value.accountId !== 'string'
      || (accountId && value.accountId !== accountId)
      || typeof value.cumulativeLosses !== 'number' || cents(value.cumulativeLosses) < 0
      || !Number.isSafeInteger(value.consecutiveLosses) || value.consecutiveLosses! < 0
      || !Array.isArray(value.settledContractIds) || !value.settledContractIds.every(validContractId)
      || (value.haltReason != null && typeof value.haltReason !== 'string')) return invalid()
    let pending: RecoveryPending | null = null
    if (value.pending !== null) {
      const saved = value.pending
      if (!saved || typeof saved.attemptId !== 'string' || !saved.attemptId
        || (saved.contractId !== null && !validContractId(saved.contractId))
        || typeof saved.stake !== 'number' || cents(saved.stake) <= 0
        || !Number.isFinite(saved.startedAt) || saved.startedAt < 0
        || (saved.contractId !== null && value.settledContractIds.includes(saved.contractId))) return invalid()
      pending = { ...saved }
    }
    return {
      version: 1,
      accountId: value.accountId,
      cumulativeLosses: value.cumulativeLosses,
      consecutiveLosses: value.consecutiveLosses!,
      pending,
      settledContractIds: [...new Set(value.settledContractIds)],
      haltReason: value.haltReason ?? null,
    }
  } catch {
    return invalid()
  }
}

export function recoveryBlockReason(
  state: RecoveryState,
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
): string | null {
  try { validateSettings(settings) } catch { return 'Invalid recovery settings' }
  if (state.haltReason) return state.haltReason
  if (state.pending) return state.pending.contractId == null
    ? 'Previous purchase is awaiting broker reconciliation'
    : 'Previous contract is awaiting settlement'
  if (state.consecutiveLosses >= settings.maxConsecutiveLosses) {
    return `Recovery stopped after ${state.consecutiveLosses} losses`
  }
  return null
}

export function canStartRecovery(
  state: RecoveryState,
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
): boolean {
  return recoveryBlockReason(state, settings) === null
}

/** Size from the latest quoted net return, with a final quote check required before buying. */
export function recoveryStake(state: RecoveryState, settings: RecoverySettings, netReturn: number): number {
  const reason = recoveryBlockReason(state, settings)
  if (reason) throw new Error(reason)
  if (!Number.isFinite(netReturn) || netReturn <= 0) {
    throw new Error('Quoted net return must be positive')
  }
  const lossCents = cents(state.cumulativeLosses)
  if (lossCents === 0) return settings.baseStake
  const neededCents = lossCents + cents(settings.targetProfit)
  const stakeCents = Math.ceil(neededCents / netReturn - MONEY_TOLERANCE)
  if (!Number.isSafeInteger(stakeCents) || stakeCents <= 0) throw new Error('Recovery stake is out of range')
  return Math.max(cents(settings.baseStake), stakeCents) / 100
}

export function validateRecoveryQuote(
  state: RecoveryState,
  settings: RecoverySettings,
  quote: { ask: number | null; payout: number | null },
  balance: number,
): void {
  const reason = recoveryBlockReason(state, settings)
  if (reason) throw new Error(reason)
  const { ask, payout } = quote
  if (ask == null || payout == null || !Number.isFinite(ask) || !Number.isFinite(payout)
    || ask <= 0 || payout <= ask) throw new Error('Invalid recovery quote')
  cents(ask)
  if (!Number.isFinite(balance) || balance < 0 || ask > balance + MONEY_TOLERANCE) {
    throw new Error('Recovery stake exceeds the available balance')
  }
  const netProfit = payout - ask
  // A USD quote is rounded to cents. Require at least the rounded-down payout
  // implied by the minimum rate, then size using the actual quoted profit.
  const minimumProfit = Math.floor(ask * settings.minNetReturn * 100 + MONEY_TOLERANCE) / 100
  if (netProfit + MONEY_TOLERANCE < minimumProfit) {
    throw new Error('Quoted net return is below the recovery minimum')
  }
  if (netProfit + MONEY_TOLERANCE < state.cumulativeLosses + settings.targetProfit) {
    throw new Error('Quoted profit does not cover previous losses and the target profit')
  }
  if (state.cumulativeLosses === 0 && Math.abs(ask - settings.baseStake) > MONEY_TOLERANCE) {
    throw new Error('Initial recovery quote must use the base stake')
  }
}

/** Persist this result before sending buy. An ambiguous reply must keep the pending intent. */
export function beginRecoveryPurchase(state: RecoveryState, pending: RecoveryPending): RecoveryState {
  if (state.haltReason) throw new Error(state.haltReason)
  if (state.pending) {
    if (state.pending.attemptId === pending.attemptId) return state
    throw new Error('A recovery purchase is already pending')
  }
  if (!pending.attemptId || cents(pending.stake) <= 0 || !Number.isFinite(pending.startedAt)
    || pending.startedAt < 0 || (pending.contractId !== null && !validContractId(pending.contractId))) {
    throw new Error('Invalid pending recovery purchase')
  }
  if (pending.contractId !== null && state.settledContractIds.includes(pending.contractId)) {
    throw new Error('Recovery contract was already settled')
  }
  return { ...state, pending: { ...pending } }
}

export function confirmRecoveryPurchase(state: RecoveryState, contractId: number): RecoveryState {
  if (!validContractId(contractId)) throw new Error('Invalid recovery contract ID')
  if (!state.pending) throw new Error('No recovery purchase is pending')
  if (state.pending.contractId === contractId) return state
  if (state.pending.contractId !== null || state.settledContractIds.includes(contractId)) {
    throw new Error('Recovery contract does not match the pending purchase')
  }
  return { ...state, pending: { ...state.pending, contractId } }
}

/** Use only after an explicit broker rejection, never after a timeout or connection failure. */
export function clearRejectedRecoveryPurchase(state: RecoveryState, attemptId: string): RecoveryState {
  if (state.pending?.attemptId !== attemptId || state.pending.contractId !== null) return state
  return { ...state, pending: null }
}

/** Call only for a terminal broker update carrying its actual profit. */
export function applyRecoverySettlement(state: RecoveryState, contractId: number, profit: number): RecoveryState {
  if (state.settledContractIds.includes(contractId) || state.pending?.contractId !== contractId) return state
  if (!Number.isFinite(profit)) throw new Error('Settlement profit is unavailable')
  // Sub-cent profit is rounded down conservatively. Losses are never understated.
  const profitCents = Math.floor(profit * 100 + MONEY_TOLERANCE)
  if (!Number.isSafeInteger(profitCents)) throw new Error('Settlement profit is out of range')
  const remainingCents = Math.max(0, cents(state.cumulativeLosses) - profitCents)
  const recovered = profit > 0 && remainingCents === 0
  return {
    ...state,
    cumulativeLosses: remainingCents / 100,
    consecutiveLosses: recovered ? 0 : state.consecutiveLosses + (profit < 0 ? 1 : 0),
    pending: null,
    settledContractIds: [...state.settledContractIds, contractId],
  }
}
