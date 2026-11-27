import { brokerNumber, reconcileContract, type TrackedContract } from '../deriv/contractTracking'
import { BrokerRequestError, type DerivTradingClient, type TradingMessage } from '../deriv/tradingClient'
import {
  buyRiseFall, proposeRiseFall, riseFallContractType,
  type RiseFallProposalQuote, type RiseFallSide, type RiseFallTradeSettings,
} from '../deriv/riseFallTrade'
import {
  applyRecoverySettlement, beginRecoveryPurchase, clearRejectedRecoveryPurchase,
  confirmRecoveryPurchase, normalizeRecoveryState, recoveryBlockReason,
  recoveryStake, validateRecoveryQuote, type RecoverySettings, type RecoveryState,
} from './recovery'

export type RiseFallEngineSettings = RecoverySettings & {
  symbol: string
  currency: string
  duration: number
  durationUnit: 's' | 'm' | 'h' | 'd'
}

type EngineOptions = {
  client: DerivTradingClient
  accountId: string
  load: () => RecoveryState
  save: (state: RecoveryState) => void
  settings: () => RiseFallEngineSettings
  onContract: (contract: TrackedContract) => void
  onError: (message: string) => void
}

/** Shared order and settlement lifecycle for browser and VPS execution. */
export class RiseFallEngine {
  private options: EngineOptions
  private busy = false
  private refreshing: Promise<void> | null = null
  private unsubscribe: (() => void) | null
  private disposed = false
  private receipts = new Map<number, TrackedContract>()
  private openContracts = 0

  constructor(options: EngineOptions) {
    this.options = options
    this.unsubscribe = options.client.subscribe(message => {
      try { this.onMessage(message) }
      catch (error) { options.onError(error instanceof Error ? error.message : String(error)) }
    })
  }

  private state(): RecoveryState {
    return normalizeRecoveryState(this.options.load(), this.options.accountId)
  }

  private save(state: RecoveryState): void {
    this.options.save(state)
  }

  private receipt(contractId: number): TrackedContract {
    const state = this.state()
    const pending = state.pending
    const existing = this.receipts.get(contractId)
    if (existing) return existing
    const row: TrackedContract = {
      accountId: this.options.accountId, contractId,
      source: pending?.source ?? 'auto', attemptId: pending?.attemptId ?? null,
      side: pending?.side ?? 'RISE', currency: pending?.currency ?? 'USD',
      contractType: pending?.contractType ?? 'CALL', barrier: pending?.side ?? 'RISE',
      absoluteBarrier: null, entrySpot: null, buyPrice: pending?.stake ?? null,
      payout: null, settled: false, status: 'open', profit: null,
    }
    this.receipts.set(contractId, row)
    return row
  }

  private confirm(contractId: number, buy?: TradingMessage): void {
    const state = this.state()
    if (!state.pending || state.pending.contractId === contractId) return
    this.save(confirmRecoveryPurchase(state, contractId))
    const row = this.receipt(contractId)
    const updated = {
      ...row,
      buyPrice: brokerNumber(buy?.buy_price) ?? row.buyPrice,
      payout: brokerNumber(buy?.payout) ?? row.payout,
      entrySpot: brokerNumber(buy?.entry_spot) ?? row.entrySpot,
    }
    this.receipts.set(contractId, updated)
    this.options.onContract(updated)
  }

  private onMessage(message: TradingMessage): void {
    if (this.disposed) return
    const pending = this.state().pending
    const buy = message.buy as TradingMessage | undefined
    const echo = message.echo_req as TradingMessage | undefined
    const passthrough = echo?.passthrough as TradingMessage | undefined
    const boughtId = brokerNumber(buy?.contract_id)
    if (pending && pending.contractId == null && boughtId != null
      && passthrough?.recoveryAttemptId === pending.attemptId) {
      this.confirm(boughtId, buy)
      void this.refresh().catch(error => this.options.onError(String(error)))
    }
    const detail = message.proposal_open_contract as TradingMessage | undefined
    if (detail) this.acceptContract(detail)
  }

  private acceptContract(detail: TradingMessage): void {
    const contractId = brokerNumber(detail.contract_id)
    const state = this.state()
    if (contractId == null || state.pending?.contractId !== contractId) return
    const previous = this.receipt(contractId)
    const updated = reconcileContract(previous, detail)
    if (updated === previous) return
    // Persist settlement before allowing another order. A duplicate update is idempotent.
    if (updated.settled && updated.profit != null) {
      this.save(applyRecoverySettlement(state, contractId, updated.profit))
    }
    this.receipts.set(contractId, updated)
    this.options.onContract(updated)
  }

  private async reconcileUnknown(): Promise<void> {
    const pending = this.state().pending
    if (!pending || pending.contractId != null || this.busy) return
    if (!pending.symbol || !pending.contractType) throw new Error('Pending purchase identity is missing. Reconcile the account before trading.')
    const start = Math.floor(pending.startedAt / 1000)
    const candidates: TradingMessage[] = []
    // Restrict the possible purchase interval to the original request. A later
    // manual trade must never be mistaken for this request after a restart.
    for (let offset = 0; ; offset += 100) {
      const result = await this.options.client.request({
        statement: 1, action_type: 'buy', date_from: Math.max(0, start - 2),
        date_to: start + 60, description: 1, limit: 100, offset,
      })
      const statement = result.statement as { transactions?: TradingMessage[] } | undefined
      if (!Array.isArray(statement?.transactions)) throw new Error('Broker purchase history is unavailable')
      for (const transaction of statement.transactions) {
        const amount = brokerNumber(transaction.amount)
        const time = brokerNumber(transaction.transaction_time)
        if (amount == null || time == null) throw new Error('Broker purchase history contains incomplete transactions')
        if (Math.abs(Math.abs(amount) - pending.stake) < 0.005 && time >= start - 2 && time <= start + 60) {
          candidates.push(transaction)
        }
      }
      if (statement.transactions.length < 100) break
      if (offset >= 9900) throw new Error('Purchase history exceeds the reconciliation window')
    }
    const matches: TradingMessage[] = []
    for (const candidate of candidates) {
      const contractId = brokerNumber(candidate.contract_id)
      if (contractId == null) throw new Error('Broker purchase history is missing a contract ID')
      const result = await this.options.client.request({ proposal_open_contract: 1, contract_id: contractId })
      const detail = result.proposal_open_contract as TradingMessage | undefined
      if (!detail) throw new Error('Broker contract details are unavailable')
      const symbol = detail.underlying_symbol ?? detail.symbol ?? detail.underlying
      if (!symbol || !detail.contract_type || brokerNumber(detail.buy_price) == null) {
        throw new Error('Broker contract identity is incomplete. Purchase remains pending.')
      }
      if (detail.contract_type === pending.contractType && symbol === pending.symbol
        && Math.abs((brokerNumber(detail.buy_price) ?? NaN) - pending.stake) < 0.005) matches.push(detail)
    }
    if (this.state().pending?.attemptId !== pending.attemptId) return
    if (matches.length === 1) {
      const detail = matches[0]!
      this.confirm(Number(detail.contract_id))
      this.acceptContract(detail)
    } else if (matches.length === 0 && Date.now() >= pending.startedAt + 60_000) {
      // A complete authoritative statement plus elapsed request window proves
      // no matching buy. Never clear an intent merely because time elapsed.
      this.save(clearRejectedRecoveryPurchase(this.state(), pending.attemptId))
    } else if (matches.length > 1) {
      throw new Error('Multiple broker purchases match the pending order. Reconcile the account before trading.')
    }
  }

  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      if (this.disposed) return
      await this.reconcileUnknown()
      const pending = this.state().pending
      if (pending?.contractId != null) {
        const response = await this.options.client.request({
          proposal_open_contract: 1, contract_id: pending.contractId,
        })
        const detail = response.proposal_open_contract as TradingMessage | undefined
        if (!detail) throw new Error('Broker settlement is unavailable')
        this.acceptContract(detail)
      }
      const response = await this.options.client.request({ portfolio: 1 })
      const portfolio = response.portfolio as { contracts?: unknown[] } | undefined
      if (!Array.isArray(portfolio?.contracts)) throw new Error('Broker open-contract check is unavailable')
      this.openContracts = portfolio.contracts.length
    })()
    try { await this.refreshing } finally { this.refreshing = null }
  }

  async quote(side: RiseFallSide, balance = Infinity): Promise<RiseFallProposalQuote> {
    const state = this.state()
    const settings = this.options.settings()
    let stake = recoveryStake(state, settings, settings.minNetReturn)
    for (let attempt = 0; attempt < 3; attempt++) {
      if (stake > balance) throw new Error('Recovery stake exceeds the available balance')
      const tradeSettings: RiseFallTradeSettings = { ...settings, stake }
      const quote = await proposeRiseFall(this.options.client, tradeSettings, side)
      if (quote.ask == null || quote.payout == null || quote.payout <= quote.ask) throw new Error('Invalid Rise/Fall quote')
      const netReturn = (quote.payout - quote.ask) / quote.ask
      const required = recoveryStake(state, settings, netReturn)
      if (quote.payout - quote.ask + 1e-8 >= state.cumulativeLosses + settings.targetProfit) {
        validateRecoveryQuote(state, settings, quote, balance === Infinity ? Number.MAX_SAFE_INTEGER : balance)
        return quote
      }
      stake = Math.max(required, Math.round((stake + 0.01) * 100) / 100)
    }
    throw new Error('A quote covering the recovery target could not be obtained')
  }

  async execute(
    side: RiseFallSide,
    opts: { attemptId: string; source: 'auto' | 'manual'; beforeBuy: () => void },
  ): Promise<TrackedContract> {
    if (this.busy) throw new Error('A trade is already in progress')
    this.busy = true
    let sent = false
    try {
      opts.beforeBuy()
      await this.refresh()
      const state = this.state()
      const settings = this.options.settings()
      const settingsSnapshot = JSON.stringify(settings)
      const reason = recoveryBlockReason(state, settings)
      if (reason) throw new Error(reason)
      if (this.openContracts > 0) throw new Error('An account contract is still open. Waiting for settlement.')
      const result = await this.options.client.request({ balance: 1 })
      const balance = result.balance as TradingMessage | undefined
      const amount = brokerNumber(balance?.balance)
      if (amount == null) throw new Error('Available account balance is unknown')
      if (balance?.currency !== settings.currency) throw new Error('Account currency changed. Refresh the connection.')
      const quote = await this.quote(side, amount)
      opts.beforeBuy()
      const fill = await buyRiseFall(this.options.client, quote, side, {
        quote, attemptId: opts.attemptId,
        onSend: () => { sent = true },
        beforeBuy: () => {
          opts.beforeBuy()
          if (this.disposed || JSON.stringify(this.options.settings()) !== settingsSnapshot) {
            throw new Error('Trading settings changed while preparing the order')
          }
          validateRecoveryQuote(this.state(), settings, quote, amount)
          this.save(beginRecoveryPurchase(this.state(), {
            attemptId: opts.attemptId, contractId: null, stake: quote.ask!, startedAt: Date.now(),
            side, symbol: settings.symbol, contractType: riseFallContractType(side),
            duration: settings.duration, durationUnit: settings.durationUnit, currency: settings.currency, source: opts.source,
          }))
        },
      })
      this.confirm(fill.contractId, fill.raw.buy as TradingMessage)
      const receipt = { ...this.receipt(fill.contractId), source: opts.source, attemptId: opts.attemptId }
      this.receipts.set(fill.contractId, receipt)
      this.options.onContract(receipt)
      return receipt
    } catch (error) {
      if (!sent || error instanceof BrokerRequestError) {
        this.save(clearRejectedRecoveryPurchase(this.state(), opts.attemptId))
      }
      throw error
    } finally {
      this.busy = false
    }
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe?.()
    this.unsubscribe = null
  }
}
