'use client'

import type { Object3D, PerspectiveCamera, Scene, Texture, WebGLRenderer } from 'three'
import { markWebglUnavailable } from '@/modules/product-3d-views-for-shop/lib/webgl-support'
import { addLights, applyEnvironment, applyFabricPaint, applyMaxAnisotropy, disposeModel, disposeRenderer, frameModel, warmKtx2Support } from '@/modules/product-3d-views-for-shop/lib/three/load-model'
import type { P3dConfig } from '@/modules/product-3d-views-for-shop/lib/config'
import type { FabricBundle } from '@/modules/product-3d-views-for-shop/lib/types'
import { nudgeStep } from '@/modules/product-3d-views-for-shop/lib/nudge'

// Drives every auto-rotating 3D thumbnail on the page from ONE WebGL context.
//
// The obvious build - a <canvas> with its own WebGLRenderer per thumbnail - falls
// over in practice. Browsers cap live WebGL contexts at somewhere around 8 to 16
// per page, and silently kill the oldest to make room once you pass it. A product
// with a dozen variations, each with a model, is past that on its own, and the
// failure is the nastiest kind: the earliest thumbnails go blank at some point
// during scrolling, on some machines, and never in front of the person who built
// the page.
//
// So: one renderer, one canvas, never in the document. Each tick it is resized to
// a thumbnail, told to draw that thumbnail's scene, and the result is blitted into
// that thumbnail's own plain 2D canvas with drawImage. One context, any number of
// thumbnails, and the per-tick cost is a copy of a 64-pixel square - which is
// nothing next to the draw itself.
//
// One rAF loop drives the lot, rather than one per thumbnail: N loops would each
// wake the compositor independently and spend more time scheduling than drawing.

type Entry = {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  scene: Scene
  camera: PerspectiveCamera
  /** What spins: the centred pivot frameModel hung the model off, never the model. */
  pivot: Object3D
  /** What gets disposed, and what the pivot has to be emptied of first. */
  model: Object3D
  /** This thumbnail's own fabric texture clones. applyFabricPaint hands back a
   *  per-mount clone of the shared master so each mount can tile it its own way;
   *  the clone is the mount's to free, and disposeModel deliberately does not
   *  touch textures (they belong to the cached master). Without this the strip
   *  leaked one texture clone per painted slot on every option change. */
  paints: Texture[]
  /**
   * Whether this thumbnail owes a frame. Always true while the strip is spinning, and
   * the only thing that gets drawn when it is not: a still thumbnail is a picture that
   * has already been painted into its own 2D canvas and stays there, so redrawing it
   * sixty times a second produces the same image at full GPU cost. Set again whenever
   * something invalidates it - a mount, or a renderer rebuilt after a context loss.
   */
  needsDraw: boolean
  /** Milliseconds of this thumbnail's one-off nudge spent so far. Only advances
   *  while the thumbnail is on screen, so one below the fold still has its turn
   *  waiting for it when the shopper scrolls down. */
  nudgeElapsed: number
  /** How much of the sweep has already been handed to the pivot, so each frame
   *  applies the difference rather than an absolute angle. */
  nudgeApplied: number
  /** Set once the nudge has run its course. Never unset: the point was made. */
  nudgeDone: boolean
}

let renderer: WebGLRenderer | null = null
let rendererFailed = false
// Set while a retire is pending (see scheduleRendererRetire). Cleared the moment
// anything asks for the renderer again.
let retireTimer: ReturnType<typeof setTimeout> | null = null
// Set the moment the shared context is lost and cleared once a replacement renderer is
// standing. Nothing is drawn in between: rendering into a dead context is at best a
// no-op and at worst a stream of console errors on every frame.
let contextLost = false
const entries = new Set<Entry>()
let frame: number | null = null
let lastTime = 0

// The site owner's viewer settings, captured from the first thumbnail to mount.
// The strip shares one renderer built once, so the renderer-level choices
// (antialias, pixel-ratio cap) are necessarily settled by whoever gets there
// first; every thumbnail on a page carries the same settings, so "first" and
// "any" are the same value. Null until the first mount, before which the loop
// has nothing to draw anyway.
let thumbSettings: P3dConfig | null = null

// Radians per second for the ENDLESS spin (autoRotateStyle 'continuous'). Slow
// enough to read the shape rather than to advertise that it moves; a thumbnail
// spinning fast enough to notice is a thumbnail nobody can actually look at. The
// site owner can switch it off entirely (thumbnailAutoRotate), or leave it on the
// default one-off nudge, which is paced by lib/nudge.ts instead.
const SPIN_RATE = 0.6

// The shopper asked their operating system for less movement, so the thumbnails
// hold still and show the model's front. The click-through to the full viewer is
// unaffected - this is about what moves without being asked, not about what the
// feature can do.
function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

// How long to wait for the browser to volunteer a restored context before rebuilding
// the renderer from scratch. Matches the stage viewer's own wait, and for the same
// reason: most browsers fire 'webglcontextrestored', some quietly never do, and
// rebuilding works either way.
const CONTEXT_RESTORE_TIMEOUT_MS = 1500

async function getRenderer(): Promise<WebGLRenderer | null> {
  // Someone wants to draw, so whatever retire was pending is off (see
  // scheduleRendererRetire). This is the common case on an option change: every
  // thumbnail unmounts and remounts, and without this the strip would take its own
  // context down and stand a new one up between the two halves of one repaint.
  if (retireTimer !== null) { clearTimeout(retireTimer); retireTimer = null }
  if (renderer) return renderer
  // A machine with no working WebGL (an old box, a locked-down browser, a
  // software renderer that gave up) must not be asked again on every thumbnail
  // and every tick. One failure settles it for the page.
  if (rendererFailed) return null
  try {
    const three = await import('three')
    renderer = new three.WebGLRenderer({ alpha: true, antialias: thumbSettings?.antialias ?? true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, thumbSettings?.pixelRatioCap ?? 2))
    // The same tone curve and exposure the stage viewer draws through. Without this
    // the strip renders at the renderer's own defaults (no curve, exposure 1) while
    // the big view next to it renders through the owner's chosen curve, so the two
    // pictures of the same model sit side by side at visibly different brightness -
    // and the thumbnail is the one that looks wrong, since the stage is what the
    // owner set up against. Every thumbnail on a page carries the same settings, so
    // reading them off whoever mounted first is the same value as reading them off
    // any of them (same bargain as antialias and the pixel-ratio cap above).
    renderer.toneMapping = {
      none: three.NoToneMapping,
      aces: three.ACESFilmicToneMapping,
      neutral: three.NeutralToneMapping,
    }[thumbSettings?.toneMapping ?? 'none']
    renderer.toneMappingExposure = thumbSettings?.exposure ?? 1
    // Lend this context to the KTX2 transcoder's one-off capability check, so it does
    // not open a WebGL context of its own to ask a question this one can answer.
    warmKtx2Support(renderer)
    watchForContextLoss(renderer)
    contextLost = false
    return renderer
  } catch {
    rendererFailed = true
    markWebglUnavailable()
    return null
  }
}

/**
 * Surviving a lost WebGL context - the failure that takes the WHOLE strip out at once,
 * since every thumbnail on the page is drawn through this one context.
 *
 * A context is not the page's to keep: a phone backgrounding the tab, a driver reset,
 * or another tab opening enough contexts to push this one out will all take it. What
 * the shopper is left with is a row of thumbnails frozen on whatever frame they last
 * managed, for the rest of their visit.
 *
 * There is nothing to resume. A restored context hands back the ability to draw but not
 * the geometry, textures or shaders that were uploaded to the dead one, so the honest
 * answer is a new renderer - which also means a new canvas, and no inherited state to
 * wonder about. Everything CPU-side survives (the scenes, the models, the texture
 * images), so the new renderer simply uploads it all again the first time it draws each
 * thumbnail. The one thing that does NOT survive is the studio environment, which was
 * built against the old renderer and is keyed to it: each scene has to be re-pointed at
 * the new one, or every metal surface in the strip goes black.
 */
function watchForContextLoss(target: WebGLRenderer): void {
  const canvas = target.domElement
  let timer: ReturnType<typeof setTimeout> | null = null

  const rebuild = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null }
    // Only ever rebuild the renderer that was lost. A teardown may have replaced or
    // dropped it while the browser was thinking about restoring.
    if (renderer !== target) return
    disposeRenderer(target)
    renderer = null
    // A lost context is not a browser that cannot do WebGL, so the one-failure-settles-
    // it latch must not be left set by this path.
    rendererFailed = false

    void getRenderer().then(async (active) => {
      if (!active) return
      for (const entry of entries) {
        await applyEnvironment(entry.scene, active, thumbSettings?.environmentIntensity ?? 1)
        entry.needsDraw = true
      }
      start()
    })
  }

  canvas.addEventListener('webglcontextlost', (event) => {
    // Without this the browser is entitled never to offer a restore at all.
    event.preventDefault()
    if (renderer !== target) return
    contextLost = true
    timer = setTimeout(rebuild, CONTEXT_RESTORE_TIMEOUT_MS)
  })
  canvas.addEventListener('webglcontextrestored', rebuild)
}

function tick(time: number): void {
  frame = null
  // Zero on the first frame of a run, since there is no previous timestamp to
  // measure from. That is the whole reason the loop must NOT decide whether to
  // carry on by looking at the resulting step: see `pending` below.
  const delta = lastTime ? Math.min((time - lastTime) / 1000, 0.1) : 0
  lastTime = time

  // Held still if the shopper asked their system for less motion, or if the
  // site owner turned the thumbnail spin off. Either one is a "no".
  const wantsMotion = !prefersReducedMotion() && (thumbSettings?.thumbnailAutoRotate ?? true)
  // The strip follows the same choice the stage does, so a shop does not end up
  // with a still viewer beside a permanently turning strip (or the reverse).
  const nudgeStyle = (thumbSettings?.autoRotateStyle ?? 'nudge') === 'nudge'
  const spinning = wantsMotion && !nudgeStyle
  const spin = spinning ? SPIN_RATE * delta : 0
  const nudgeSweep = ((thumbSettings?.autoRotateSweep ?? 40) * Math.PI) / 180
  // Whether anything still owes work - a frame it has not been able to draw yet, or a
  // nudge it has not finished - which is what keeps the loop alive on a strip that is
  // not endlessly spinning.
  //
  // It must NEVER be the per-frame step that decides this. `spin` is zero on the first
  // frame of every run (delta is zero, there being no previous timestamp), so a loop
  // that carried on only while `spin > 0` scheduled no second frame, reset lastTime on
  // the way out, and left every later `start()` repeating that same dead first frame:
  // the whole strip drew one still picture and never moved again, on every site, with
  // auto-rotate switched firmly on. Intent, not step.
  let pending = false

  if (renderer && !contextLost) {
    for (const entry of entries) {
      // A thumbnail scrolled out of the viewport is still being drawn without
      // this check, which on a long category page is a lot of GPU spent on
      // pictures nobody is looking at.
      const owesNudge = wantsMotion && nudgeStyle && !entry.nudgeDone
      if (!isVisible(entry.canvas)) {
        // One that has never been drawn still owes its first frame, for whenever it
        // scrolls in. One already drawn owes nothing: its 2D canvas is still holding
        // the picture. A nudge not yet spent is owed too - it is waiting for this
        // thumbnail to be looked at, which is the point of it.
        pending ||= entry.needsDraw || owesNudge
        continue
      }
      // The nudge: this thumbnail's one turn, eased in and out, spent the first time
      // it is actually on screen. Same tween and duration as the stage viewer, so the
      // strip and the big view read as the same gesture.
      let turn = spin
      if (owesNudge) {
        const next = nudgeStep({ elapsed: entry.nudgeElapsed, applied: entry.nudgeApplied }, delta * 1000, nudgeSweep)
        turn += next.turn
        entry.nudgeElapsed = next.state.elapsed
        entry.nudgeApplied = next.state.applied
        entry.nudgeDone = next.done
        if (!next.done) pending = true
        entry.needsDraw = true
      }
      // A still strip - reduced motion, the owner's own choice, or a nudge already
      // spent - draws each thumbnail once and then leaves it alone. Redrawing an
      // unchanging picture sixty times a second is a phone's battery spent on nothing
      // whatsoever.
      if (turn === 0 && !entry.needsDraw) continue
      entry.pivot.rotation.y += turn
      const { width, height } = entry.canvas
      if (width === 0 || height === 0) { pending = true; continue }
      renderer.setSize(width, height, false)
      renderer.render(entry.scene, entry.camera)
      entry.ctx.clearRect(0, 0, width, height)
      entry.ctx.drawImage(renderer.domElement, 0, 0, width, height)
      entry.needsDraw = false
    }
  } else if (entries.size > 0) {
    // No renderer yet, or waiting on a context to come back: everything still owes a
    // frame, so keep the loop turning until there is something to draw with.
    pending = true
  }

  if (entries.size > 0 && (spinning || pending)) frame = requestAnimationFrame(tick)
  else lastTime = 0
}

function isVisible(canvas: HTMLCanvasElement): boolean {
  const box = canvas.getBoundingClientRect()
  return box.bottom > 0 && box.top < window.innerHeight && box.width > 0
}

function start(): void {
  if (frame === null && entries.size > 0) frame = requestAnimationFrame(tick)
}

/**
 * Put an auto-rotating model into `canvas`. Returns a teardown that removes it
 * from the loop and frees its GPU memory; callers MUST call it (an effect cleanup
 * is the intended home), or a shopper changing variation piles up models nothing
 * will ever collect.
 *
 * Returns null when this browser cannot render at all, which the caller shows as
 * a plain still rather than a broken box.
 */
export async function mountThumb(
  canvas: HTMLCanvasElement,
  model: Object3D,
  settings: P3dConfig,
  fabric?: FabricBundle['slots'],
): Promise<(() => void) | null> {
  // Captured before the renderer is built, so getRenderer sees the owner's
  // antialias/pixel-ratio choices on the very first thumbnail rather than a frame
  // late. Every thumbnail passes the same settings, so a later mount overwriting
  // this is a no-op in practice.
  thumbSettings = settings
  const active = await getRenderer()
  if (!active) return null
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const { Scene, PerspectiveCamera } = await import('three')
  const scene = new Scene()
  await addLights(scene, active, settings)
  const pivot = await frameModel(scene, model)
  // Same filtering the stage viewer gets: a thumbnail spins, so its surfaces are
  // seen at an angle constantly, and without this the weave on them muddies too.
  applyMaxAnisotropy(model, active)

  // Same paints the stage is showing, or the thumbnail underneath a painted
  // variation shows the file's original colours while the shopper's chosen
  // fabric is only on the big view - the exact "which one is real" confusion the
  // gallery is meant to avoid. Each paint hands back a per-mount texture clone,
  // which is this thumbnail's to free (see the teardown) - disposeModel does not
  // touch textures, because the ones a model arrives with belong to the cached
  // master and to every other mount cloned from it.
  const paints: Texture[] = []
  for (const slot of fabric ?? []) {
    const tex = await applyFabricPaint(model, slot)
    if (tex) paints.push(tex)
  }

  const camera = new PerspectiveCamera(40, 1, 0.1, 100)
  camera.position.set(0, 0.6, 4)
  camera.lookAt(0, 0, 0)

  const entry: Entry = {
    canvas, ctx, scene, camera, pivot, model, paints, needsDraw: true,
    nudgeElapsed: 0, nudgeApplied: 0, nudgeDone: false,
  }
  entries.add(entry)
  start()

  return () => {
    entries.delete(entry)
    scene.remove(pivot)
    // This mount's own paint clones, freed before the model they hang off. The
    // masters they were cloned from stay in the shared texture cache.
    for (const tex of entry.paints) tex.dispose()
    entry.paints.length = 0
    disposeModel(model)
    if (entries.size === 0) scheduleRendererRetire()
  }
}

// How long an empty strip keeps its context before giving it back.
//
// The renderer outlives any one thumbnail - it is the page's, not one entry's - but
// with nothing left to draw there is no reason to hold a WebGL context open, and a
// product page with a viewer open wants the context budget more than an empty strip
// does. That much has always been true. What was NOT true is that an empty strip
// means the strip is finished with: React unmounts every thumbnail before it mounts
// the replacements, so the count passes through zero on every single option change,
// and the strip was taking its context down and standing a new one up each time.
//
// That is the expensive direction to be wrong in. `WebGLRenderer.dispose()` does not
// hand the context back (see disposeRenderer), so each of those retired contexts
// stayed live until the collector got round to the orphaned canvas holding it, and a
// browser that runs out of its context budget force-loses the OLDEST live context -
// which on a product page is the stage viewer the shopper is dragging. Measured on a
// live product page: thirty-nine WebGL contexts opened over about thirty-five option
// changes, none of them given back at the time.
//
// So the retire waits, and any mount inside the window cancels it (see getRenderer).
// A remount cycle - unmount all, mount all, milliseconds apart - now keeps the one
// context it started with, and only a strip that is genuinely done gives it back.
const RENDERER_RETIRE_MS = 10_000

function scheduleRendererRetire(): void {
  if (retireTimer !== null) return
  retireTimer = setTimeout(() => {
    retireTimer = null
    // Something mounted after all - or the renderer has already gone.
    if (entries.size > 0 || !renderer) return
    disposeRenderer(renderer)
    renderer = null
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    lastTime = 0
  }, RENDERER_RETIRE_MS)
}
