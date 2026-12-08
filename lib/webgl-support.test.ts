import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isWebglUnavailable, markWebglUnavailable, resetWebglSupport } from '@/modules/product-3d-views-for-shop/lib/webgl-support'

// A document whose canvases hand back `context` from getContext('webgl2').
function stubBrowser(context: unknown, hasWebgl2 = true): void {
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) })
  if (hasWebgl2) vi.stubGlobal('WebGL2RenderingContext', class {})
}

describe('webgl support', () => {
  beforeEach(() => resetWebglSupport())
  afterEach(() => vi.unstubAllGlobals())

  it('assumes 3D works during a server render', () => {
    expect(isWebglUnavailable()).toBe(false)
  })

  it('is unavailable when the browser has no WebGL2 at all', () => {
    stubBrowser(null, false)
    expect(isWebglUnavailable()).toBe(true)
  })

  it('is unavailable when a WebGL2 context is refused', () => {
    stubBrowser(null)
    expect(isWebglUnavailable()).toBe(true)
  })

  it('is unavailable when asking throws', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => { throw new Error('refused') } }) })
    vi.stubGlobal('WebGL2RenderingContext', class {})
    expect(isWebglUnavailable()).toBe(true)
  })

  it('hands the probe context straight back when one is made', () => {
    const loseContext = vi.fn()
    stubBrowser({ getExtension: () => ({ loseContext }) })
    expect(isWebglUnavailable()).toBe(false)
    expect(loseContext).toHaveBeenCalledOnce()
  })

  it('asks once per page', () => {
    const getExtension = vi.fn(() => null)
    stubBrowser({ getExtension })
    isWebglUnavailable()
    isWebglUnavailable()
    expect(getExtension).toHaveBeenCalledOnce()
  })

  it('takes a failed renderer as final, even after the probe passed', () => {
    stubBrowser({ getExtension: () => null })
    expect(isWebglUnavailable()).toBe(false)
    markWebglUnavailable()
    expect(isWebglUnavailable()).toBe(true)
  })
})
