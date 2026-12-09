import { afterEach, describe, expect, it, vi } from 'vitest'
import { AmbientService } from '../src/service.ts'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'

/** Minimal ctx exposing an optional token-meter service. */
function makeCtx(meter: { measure(): TokenMeasurement } | undefined) {
  return {
    reflect: { provide() {} },
    get(name: string): unknown {
      if (name === 'tokenMeter') return meter
      return undefined
    },
  }
}

/** Fake session object (the service only forwards it to the meter). */
const fakeSession = {} as never

describe('AmbientService tokens', () => {
  it('reports token-meter-unavailable when no token-meter service is mounted', () => {
    const svc = new AmbientService(makeCtx(undefined) as never, {})
    expect(svc.tokens(fakeSession)).toEqual({ ok: false, error: 'token-meter-unavailable' })
  })

  it('forwards the measurement totals', () => {
    const meter = { measure: () => ({ totalTokens: 1200, surfaceTokens: 300 }) }
    const svc = new AmbientService(makeCtx(meter) as never, {})
    expect(svc.tokens(fakeSession)).toEqual({ ok: true, totalTokens: 1200, surfaceTokens: 300 })
  })

  it('degrades a throwing meter into an error code', () => {
    const meter = { measure: () => { throw new Error('boom') } }
    const svc = new AmbientService(makeCtx(meter) as never, {})
    const view = svc.tokens(fakeSession)
    expect(view.ok).toBe(false)
    expect(view.error).toBe('boom')
  })
})

/** Minimal ctx exposing a credentials service that resolves one key. */
function makeBalanceCtx(resolve: () => Promise<{ value: string } | undefined>) {
  return {
    reflect: { provide() {} },
    get(name: string): unknown {
      if (name === 'credentials') return { resolve }
      return undefined
    },
  }
}

describe('AmbientService balance', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('caches an error view for the refresh window instead of re-querying', async () => {
    const resolve = vi.fn(async () => undefined)
    const svc = new AmbientService(makeBalanceCtx(resolve) as never, { refreshIntervalSeconds: 30 })
    const first = await svc.view()
    const second = await svc.view()
    expect(first.error).toBe('missing-credential')
    expect(second).toBe(first)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('joins an in-flight query on refresh instead of duplicating it', async () => {
    let release!: (value: { value: string }) => void
    const resolve = vi.fn(() => new Promise<{ value: string }>((done) => { release = done }))
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        is_available: true,
        balance_infos: [
          { currency: 'CNY', total_balance: '10.00', granted_balance: '1.00', topped_up_balance: '9.00' },
          { currency: 'USD' },
          'garbage',
        ],
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const svc = new AmbientService(makeBalanceCtx(resolve) as never, { refreshIntervalSeconds: 30 })
    const pendingView = svc.view()
    const pendingRefresh = svc.refresh()
    release({ value: 'sk-test' })
    const [view, refreshed] = await Promise.all([pendingView, pendingRefresh])
    expect(refreshed).toBe(view)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // Malformed provider entries are dropped, the well-formed one totals.
    expect(view.balances).toHaveLength(1)
    expect(view.total).toBe(10)
    expect(view.currency).toBe('CNY')
  })

  it('degrades a throwing credential resolve into an error view', async () => {
    const resolve = vi.fn(async () => { throw new Error('vault-down') })
    const svc = new AmbientService(makeBalanceCtx(resolve) as never, {})
    const view = await svc.view()
    expect(view.error).toBe('vault-down')
    expect(view.balances).toEqual([])
  })
})
