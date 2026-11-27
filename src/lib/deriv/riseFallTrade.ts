import type { DerivTradingClient } from './tradingClient'
import { brokerNumber } from './contractTracking'
import { QUOTE_MAX_AGE_SEC } from './quoteEconomics'

export type RiseFallSide = 'RISE' | 'FALL'
export type RiseFallContractType = 'CALL' | 'PUT'

export type RiseFallTradeSettings = {
  symbol: string
  currency: string
  stake: number
  duration: number
  durationUnit: 's' | 'm' | 'h' | 'd'
}

export type RiseFallProposalQuote = RiseFallTradeSettings & {
  side: RiseFallSide
  barrier: RiseFallSide
  contractType: RiseFallContractType
  proposalId: string
  ask: number | null
  payout: number | null
  spot: number | null
  responseEpoch: number
  raw: Record<string, unknown>
}

export type RiseFallBuyResult = {
  barrier: RiseFallSide
  contractType: RiseFallContractType
  proposalId: string
  contractId: number
  buyPrice: number | null
  payout: number | null
  entrySpot: number | null
  raw: Record<string, unknown>
}

export type RiseFallBuyGate = {
  /** Buy this exact verified proposal instead of requesting another quote. */
  quote?: RiseFallProposalQuote
  beforeBuy?: (quote: RiseFallProposalQuote) => void | Promise<void>
  onSend?: () => void
  attemptId?: string
}

export function riseFallContractType(side: RiseFallSide): RiseFallContractType {
  if (side === 'RISE') return 'CALL'
  if (side === 'FALL') return 'PUT'
  throw new Error('Rise/Fall requires a RISE or FALL signal')
}

export async function proposeRiseFall(
  client: DerivTradingClient,
  settings: RiseFallTradeSettings,
  side: RiseFallSide,
): Promise<RiseFallProposalQuote> {
  const contractType = riseFallContractType(side)
  const response = await client.request({
    proposal: 1,
    amount: settings.stake,
    basis: 'stake',
    contract_type: contractType,
    currency: settings.currency,
    duration: settings.duration,
    duration_unit: settings.durationUnit,
    underlying_symbol: settings.symbol,
  })
  const proposal = response.proposal as Record<string, unknown> | undefined
  return {
    ...settings,
    side,
    barrier: side,
    contractType,
    proposalId: typeof proposal?.id === 'string' ? proposal.id : '',
    ask: brokerNumber(proposal?.ask_price),
    payout: brokerNumber(proposal?.payout),
    spot: brokerNumber(proposal?.spot),
    responseEpoch: Date.now() / 1000,
    raw: response,
  }
}

function validateQuote(quote: RiseFallProposalQuote, settings: RiseFallTradeSettings, side: RiseFallSide): void {
  if (!quote.proposalId || quote.ask == null || !Number.isFinite(quote.ask) || quote.ask <= 0
    || quote.payout == null || !Number.isFinite(quote.payout) || quote.payout <= quote.ask) {
    throw new Error('Invalid Rise/Fall proposal')
  }
  if (quote.contractType !== riseFallContractType(side) || quote.side !== side
    || quote.symbol !== settings.symbol || quote.currency !== settings.currency
    || quote.duration !== settings.duration || quote.durationUnit !== settings.durationUnit
    || quote.stake !== settings.stake || Math.abs(quote.ask - settings.stake) > 1e-8) {
    throw new Error('Rise/Fall proposal does not match the requested trade')
  }
  const age = Date.now() / 1000 - quote.responseEpoch
  if (!Number.isFinite(age) || age < 0 || age > QUOTE_MAX_AGE_SEC) {
    throw new Error('Rise/Fall proposal expired')
  }
}

export async function buyRiseFall(
  client: DerivTradingClient,
  settings: RiseFallTradeSettings,
  side: RiseFallSide,
  gate?: RiseFallBuyGate,
): Promise<RiseFallBuyResult> {
  const quote = gate?.quote ?? await proposeRiseFall(client, settings, side)
  validateQuote(quote, settings, side)
  if (gate?.beforeBuy) await gate.beforeBuy(quote)
  validateQuote(quote, settings, side)
  gate?.onSend?.()
  const response = await client.request({
    buy: quote.proposalId, price: quote.ask,
    ...(gate?.attemptId ? { passthrough: { recoveryAttemptId: gate.attemptId } } : {}),
  })
  const buy = response.buy as Record<string, unknown> | undefined
  const contractId = brokerNumber(buy?.contract_id)
  if (contractId == null || !Number.isSafeInteger(contractId) || contractId <= 0) {
    throw new Error('Broker did not confirm a purchase with a contract ID')
  }
  return {
    barrier: side,
    contractType: quote.contractType,
    proposalId: quote.proposalId,
    contractId,
    buyPrice: brokerNumber(buy?.buy_price),
    payout: brokerNumber(buy?.payout),
    entrySpot: brokerNumber(buy?.entry_spot),
    raw: response,
  }
}
