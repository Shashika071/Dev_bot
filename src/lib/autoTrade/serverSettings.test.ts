import { describe, expect, it } from 'vitest'
import {
  credentialsReady,
  publicServerAutoSettings,
  sanitizeServerAutoSettings,
} from './serverSettings'

describe('server auto settings', () => {
  it('boots Auto OFF and ignores incomplete credentials', () => {
    const s = sanitizeServerAutoSettings({ autoEnabled: true, appId: '1' })
    expect(s.autoEnabled).toBe(false)
    expect(credentialsReady(s)).toBe(false)
  })

  it('never returns full token in public status', () => {
    const s = sanitizeServerAutoSettings({
      token: 'abcdefghijklmnop',
      appId: 'app',
      accountId: 'acc',
    })
    const pub = publicServerAutoSettings(s)
    expect(pub.token).not.toBe(s.token)
    expect(pub.tokenSet).toBe(true)
    expect(pub.token).toBe('')
  })

  it('migrates Touch settings to fixed-stake Rise/Fall with Auto off', () => {
    const s = sanitizeServerAutoSettings({ autoEnabled: true, stake: 56, duration: 7 })
    expect(s).toMatchObject({ protocolVersion: 3, contractType: 'RISE_FALL', strategyId: 'C5_REACTOR',
      autoEnabled: false, stake: .35, baseStake: .35, useFullStake: false, duration: 9, maxConsecutiveLosses: 6 })
  })
})
