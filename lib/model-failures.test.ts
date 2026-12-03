import { beforeEach, describe, expect, it } from 'vitest'
import { isModelFailed, markModelFailed, markModelLoaded, resetModelFailures } from '@/modules/product-3d-views-for-shop/lib/model-failures'

describe('model failures', () => {
  beforeEach(() => resetModelFailures())

  it('treats a file nobody has tried as not failed', () => {
    expect(isModelFailed('/a.glb')).toBe(false)
  })

  it('remembers a failure until the same file loads', () => {
    markModelFailed('/a.glb')
    expect(isModelFailed('/a.glb')).toBe(true)
    markModelLoaded('/a.glb')
    expect(isModelFailed('/a.glb')).toBe(false)
  })

  it('keeps files apart', () => {
    markModelFailed('/a.glb')
    markModelLoaded('/b.glb')
    expect(isModelFailed('/a.glb')).toBe(true)
    expect(isModelFailed('/b.glb')).toBe(false)
  })

  it('lets a later failure overturn an earlier success', () => {
    markModelLoaded('/a.glb')
    markModelFailed('/a.glb')
    expect(isModelFailed('/a.glb')).toBe(true)
  })
})
