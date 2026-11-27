import { expect, it } from 'vitest'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

it('starts the migrated worker disabled and exposes authenticated Rise/Fall controls', async () => {
  const parent = resolve('research-output', 'tests')
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(join(parent, 'rise-fall-worker-'))
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ autoEnabled: true, stake: 56, useFullStake: true }))
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = (reserve.address() as { port: number }).port
  await new Promise<void>(done => reserve.close(() => done()))
  const child = spawn(process.execPath, ['scripts/auto-trade-worker.mjs'], {
    cwd: process.cwd(), windowsHide: true, env: { ...process.env,
      AUTO_TRADE_DATA_ROOT: root, AUTO_TRADE_API_PORT: String(port), AUTO_TRADE_API_HOST: '127.0.0.1',
      AUTO_TRADE_API_TOKEN: 'worker-test-only', AUTO_TRADE_ALLOW_INSECURE: 'false',
      AUTO_TRADE_APP_ID: '', AUTO_TRADE_TOKEN: '', AUTO_TRADE_ACCOUNT_ID: '', AUTO_TRADE_ENABLED: 'false',
      VITE_DERIV_PUBLIC_WS: 'ws://127.0.0.1:9', VITE_DERIV_SYMBOL: 'R_100',
    },
  })
  let logs = ''
  child.stdout.on('data', data => { logs += String(data) })
  child.stderr.on('data', data => { logs += String(data) })
  const base = `http://127.0.0.1:${port}`
  try {
    let ready = false
    const deadline = Date.now() + 15_000
    while (!ready && Date.now() < deadline) {
      try { ready = (await fetch(`${base}/health`)).ok } catch { /* startup */ }
      if (child.exitCode != null) throw new Error(logs)
      if (!ready) await new Promise(done => setTimeout(done, 50))
    }
    if (!ready) throw new Error(logs || 'Worker did not start')
    expect((await fetch(`${base}/status`)).status).toBe(401)
    const headers = { Authorization: 'Bearer worker-test-only', 'Content-Type': 'application/json' }
    const status = await fetch(`${base}/status`, { headers }).then(response => response.json())
    expect(status).toMatchObject({ protocolVersion: 3, contractType: 'RISE_FALL', autoEnabled: false })
    expect(status.settings).toMatchObject({ baseStake: .35, duration: 9, useFullStake: false, maxConsecutiveLosses: 6, token: '' })
    const enable = await fetch(`${base}/control/enable`, { method: 'POST', headers })
    expect(enable.status).toBe(409)
    expect((await enable.json()).error).toContain('credentials')
  } finally {
    const exited = child.exitCode == null ? once(child, 'exit') : Promise.resolve()
    child.kill('SIGTERM')
    await exited
    if (resolve(root).startsWith(parent + sep + 'rise-fall-worker-')) rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
