import { describe, it, expect } from 'vitest'
import { withCustomColours } from '@/modules/product-3d-views-for-shop/lib/custom-colours'

const base = [{ materialName: 'Felt', textureUrl: '', colour: '#333333', repeat: 1, rotationDeg: 0, gloss: 0, autoScale: null }]
const custom = [{ materialName: 'Exterior', optionId: 'opt-ext', gloss: 0 }]

describe('withCustomColours', () => {
  it('paints a named part in the colour announced for its option', () => {
    expect(withCustomColours(base, custom, { 'opt-ext': '#5e2129' })).toEqual([
      ...base,
      { materialName: 'Exterior', textureUrl: '', colour: '#5e2129', repeat: 1, rotationDeg: 0, gloss: 0, autoScale: null },
    ])
  })
  it('leaves the part unpainted until a colour is announced', () => {
    expect(withCustomColours(base, custom, {})).toBe(base)
    expect(withCustomColours(base, custom, { 'other-option': '#ffffff' })).toBe(base)
  })
  it('hands back the same slots when there are no custom parts', () => {
    expect(withCustomColours(base, undefined, { 'opt-ext': '#5e2129' })).toBe(base)
    expect(withCustomColours(base, [], { 'opt-ext': '#5e2129' })).toBe(base)
  })
})
