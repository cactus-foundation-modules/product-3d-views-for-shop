'use client'

import { useSyncExternalStore } from 'react'

// Which model files have refused to load on this page, shared between the stage
// and the thumbnail strip.
//
// The two are separate components, mounted separately by the host gallery, and
// neither can see the other's state. But a model that will not load has to be
// answered in both places at once: the stage hands itself back to the product's
// photograph, and the model's thumbnail goes grey and stops offering a view that
// is not there. So whichever of them finds out first - the viewer building the
// model, or a thumbnail loading it - says so here, and the other reads it.
//
// Keyed by url, the same key the model cache uses, so two variations pointing at
// one broken file are both answered by one failure. A file is "failed" from the
// moment a load of it fails until a later load of it succeeds: the model cache
// drops a failed load rather than remembering it (see load-model.ts), so a retry
// genuinely is one, and a success clears the mark.

type Outcome = 'failed' | 'loaded'

const outcomes = new Map<string, Outcome>()
const listeners = new Set<() => void>()
// Bumped on every real change, and what useSyncExternalStore compares - a Map
// mutated in place would read as "nothing changed" to it.
let version = 0

function set(url: string, outcome: Outcome): void {
  if (outcomes.get(url) === outcome) return
  outcomes.set(url, outcome)
  version++
  for (const listener of listeners) listener()
}

/** A load or build of this file has failed. */
export function markModelFailed(url: string): void {
  set(url, 'failed')
}

/** A load or build of this file has succeeded, clearing any earlier failure. */
export function markModelLoaded(url: string): void {
  set(url, 'loaded')
}

/** Whether this file's most recent load failed. Unknown files have not. */
export function isModelFailed(url: string): boolean {
  return outcomes.get(url) === 'failed'
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const getVersion = (): number => version
// Nothing has failed during a server render - no model has been asked for yet.
const getServerVersion = (): number => 0

/**
 * Re-renders the caller whenever any file's outcome changes, and returns the
 * reader to ask with. One subscription per component rather than one per url,
 * so the strip can ask about every thumbnail it shows.
 */
export function useModelFailures(): (url: string) => boolean {
  useSyncExternalStore(subscribe, getVersion, getServerVersion)
  return isModelFailed
}

/** Test seam: forget every outcome. */
export function resetModelFailures(): void {
  outcomes.clear()
  version++
  for (const listener of listeners) listener()
}
