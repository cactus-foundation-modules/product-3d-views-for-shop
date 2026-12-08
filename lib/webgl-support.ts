import { useSyncExternalStore } from 'react'

// Whether this browser can draw a 3D model at all, decided once per page.
//
// three.js renders through WebGL2 and nothing else - it dropped WebGL1 years ago. A
// browser that cannot make a WebGL2 context (a blocklisted graphics driver, WebGL2
// switched off, hardware acceleration unavailable; Firefox reports this one as
// "AllowWebgl2:false restricts context creation on this system") can never show a
// model, however many times it is asked. Left to find that out model by model, the
// page offered 3D thumbnails that went grey one at a time, led the stage with a model
// that then apologised, and filled the console with a pair of WebGL errors per file.
//
// So the question is asked once, up front, and every 3D surface reads the answer: the
// strip offers no 3D thumbnails, the stage stays on the photographs, a product card
// keeps its picture, and the background preload fetches nothing. The shopper sees an
// ordinary photo gallery, which is the best this machine can do.
//
// Two ways to learn the answer, and either is final for the page:
//  - the probe below, run the first time anything asks; and
//  - markWebglUnavailable, from a renderer that failed to build anyway (a viewer, the
//    thumbnail strip, the KTX2 capability check). The probe can pass on a machine
//    whose real renderer is then refused - a context with antialias asked for, say -
//    and that refusal is just as conclusive.

let unavailable: boolean | null = null
const listeners = new Set<() => void>()

/**
 * Can a WebGL2 context be made here? Costs one context for an instant: it is handed
 * straight back with WEBGL_lose_context, since a context merely dropped stays live
 * until the collector finds its canvas and counts against the browser's cap of around
 * sixteen in the meantime.
 */
function probe(): boolean {
  if (typeof WebGL2RenderingContext === 'undefined') return false
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) return false
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return true
  } catch {
    return false
  }
}

/**
 * True once this browser is known to be unable to draw a model. Always false during a
 * server render, where nothing is drawn and there is no browser to ask.
 */
export function isWebglUnavailable(): boolean {
  if (typeof document === 'undefined') return false
  if (unavailable === null) unavailable = !probe()
  return unavailable
}

/** A renderer could not be built on this browser after all. Final for the page. */
export function markWebglUnavailable(): void {
  if (unavailable === true) return
  unavailable = true
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// The server render, and the hydration pass that must match it, assume 3D works: that
// is true for nearly every visitor, and the one whose browser cannot is corrected on
// the very next render.
const getServerSnapshot = (): boolean => false

/** isWebglUnavailable as a hook: re-renders the caller if the answer turns to "no". */
export function useWebglUnavailable(): boolean {
  return useSyncExternalStore(subscribe, isWebglUnavailable, getServerSnapshot)
}

/** Test seam: forget the answer, so the next ask probes again. */
export function resetWebglSupport(): void {
  unavailable = null
}
