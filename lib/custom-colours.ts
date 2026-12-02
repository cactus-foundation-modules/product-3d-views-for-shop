'use client'

// The colours a shopper TYPES IN on the product page, painted onto the model.
//
// A paint option can offer "any other colour" - a RAL option's custom choice, where
// the shopper keys in a chart code. That choice is one variation for every colour
// it stands for, so the fabric resolver cannot know which colour to paint and names
// the part instead (FabricBundle.customColourSlots). The colour itself lives with
// shop-variations, which announces it to the page on its variant-selection event as
// `customColours` (option id -> '#rrggbb'). This file is this module's half of that
// contract, read without importing shop-variations, the same no-import seam as
// use-model-context.ts:
//
//   Event:    'cactus-shop-variant-selection'
//   Snapshot: window.__cactusVariantSelection
import { useEffect, useState } from 'react'
import type { FabricBundle } from '@/modules/product-3d-views-for-shop/lib/types'

const VARIANT_SELECTION_EVENT = 'cactus-shop-variant-selection'

type SelectionDetail = { parentProductId?: string | null; customColours?: Record<string, string> }

const HEX = /^#[0-9a-f]{6}$/i

function readColours(detail: SelectionDetail | null | undefined, parentProductId: string): Record<string, string> {
  if (!detail) return {}
  if (detail.parentProductId && detail.parentProductId !== parentProductId) return {}
  const out: Record<string, string> = {}
  for (const [optionId, colour] of Object.entries(detail.customColours ?? {})) {
    if (typeof colour === 'string' && HEX.test(colour)) out[optionId] = colour.toLowerCase()
  }
  return out
}

/** The typed-in colours announced for this product, by option id. Empty until there are any. */
export function useCustomColours(parentProductId: string): Record<string, string> {
  const [colours, setColours] = useState<Record<string, string>>(() => {
    if (typeof window === 'undefined') return {}
    const w = window as Window & { __cactusVariantSelection?: SelectionDetail }
    return readColours(w.__cactusVariantSelection, parentProductId)
  })
  useEffect(() => {
    const onChange = (e: Event) => {
      const next = readColours((e as CustomEvent<SelectionDetail>).detail, parentProductId)
      // Only a real change re-renders: the event fires for every pick, most of which
      // leave the typed-in colours exactly as they were.
      setColours((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
    }
    window.addEventListener(VARIANT_SELECTION_EVENT, onChange)
    return () => window.removeEventListener(VARIANT_SELECTION_EVENT, onChange)
  }, [parentProductId])
  return colours
}

/**
 * A bundle's own slots plus a flat paint for each custom-colour part whose colour
 * the page has announced. A part with no colour announced yet is left out, so it
 * shows unpainted - its look before any of this existed - rather than some guess.
 */
export function withCustomColours(
  slots: FabricBundle['slots'],
  customSlots: FabricBundle['customColourSlots'],
  colours: Record<string, string>,
): FabricBundle['slots'] {
  if (!customSlots || customSlots.length === 0) return slots
  const extra = customSlots.flatMap((s) => {
    const colour = colours[s.optionId]
    if (!colour) return []
    return [{ materialName: s.materialName, textureUrl: '', colour, repeat: 1, rotationDeg: 0, gloss: s.gloss, autoScale: null }]
  })
  return extra.length > 0 ? [...slots, ...extra] : slots
}
