import { afterEach, expect, it, vi } from 'vitest'
import { fetchVpsAutoHealth, fetchVpsAutoStatus } from './autoApi'

afterEach(() => vi.unstubAllGlobals())

it('does not mistake the SPA fallback for a running worker', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Application</html>', { status: 200 })))
  expect(await fetchVpsAutoHealth()).toBe(false)
  expect(await fetchVpsAutoStatus()).toBeNull()
})

it('recognizes only an authenticated worker status and bounds network waits', async () => {
  const request = vi.fn(async () => Response.json({ ok: true, worker: 'autotrade', protocolVersion: 3 }))
  vi.stubGlobal('fetch', request)
  expect(await fetchVpsAutoHealth()).toBe(true)
  expect(await fetchVpsAutoStatus()).toMatchObject({ protocolVersion: 3 })
  expect((request.mock.calls[0] as unknown[])[1]).toMatchObject({ signal: expect.any(AbortSignal) })
})
