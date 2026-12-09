'use client'

// The full viewer: the thing that takes over the gallery's main image when a
// shopper picks a 3D thumbnail. Orbit (tilt), pan and zoom, on its own WebGL
// context - unlike the thumbnails, there is only ever one of these on screen, so
// it can have a renderer to itself and drive it straight into a real canvas.
//
// It moves by itself until the shopper touches it, and then stops for good. A
// model that keeps spinning while someone is trying to look at one corner of it is
// fighting them; the motion is there to say "this moves", and once they have taken
// it up it has done its job. How much motion is the site owner's call
// (autoRotateStyle): a single eased nudge the first time the stage is on screen,
// which is the default and leaves the GPU idle for the rest of the visit, or the
// old endless turn.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Object3D, Texture, WebGLRenderer as ThreeRenderer } from 'three'
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { markWebglUnavailable } from '@/modules/product-3d-views-for-shop/lib/webgl-support'
import { addLights, addShadowCatcher, applyFabricPaint, applyMaxAnisotropy, disposeModel, disposeRenderer, frameModel, loadModel, prefetchTexture, resetFabricPaint, warmKtx2Support } from '@/modules/product-3d-views-for-shop/lib/three/load-model'
import { detectArSupport, bakeUsdzUrl, startWebXrAr, type ArKind } from '@/modules/product-3d-views-for-shop/lib/three/ar'
import { nudgeStep } from '@/modules/product-3d-views-for-shop/lib/nudge'
import { createAnimationToggle, type AnimationToggle } from '@/modules/product-3d-views-for-shop/lib/three/animation-toggle'
import { createClipSet, clipForHit, hasClickTargets, reachablePoses, type ClipInfo, type ClipSet } from '@/modules/product-3d-views-for-shop/lib/three/clip-set'
import { animationLabel, hoverLabel, partLabel } from '@/modules/product-3d-views-for-shop/lib/animation-labels'
import type { FabricBundle, P3dItem } from '@/modules/product-3d-views-for-shop/lib/types'
import type { P3dConfig } from '@/modules/product-3d-views-for-shop/lib/config'
import { markModelFailed, markModelLoaded } from '@/modules/product-3d-views-for-shop/lib/model-failures'

type Status = 'loading' | 'ready' | 'failed'

// The view a shopper had when the last stage viewer was torn down: camera framing,
// the model's own turn (spin mode), and the touch latches. Captured in dispose and
// re-applied by the next build, so choosing an option that swaps the model (a
// headrest, a different base) does not snap the view back to the opening framing -
// the shopper zoomed in on a corner stays on that corner while the model changes
// under them. Module-scope, not a ref: a fabric product's stage remounts across the
// painted/unpainted component boundary, which destroys any per-component state, and
// there is only ever one stage viewer on screen at a time. frameModel normalises
// every model into the same 2-unit box at the origin, which is what makes a camera
// position from one model meaningful on another.
type CarriedView = {
  position: { x: number; y: number; z: number }
  target: { x: number; y: number; z: number }
  pivotY: number
  touched: boolean
  moved: boolean
  // Whether the idle turn was actually running when the old viewer was torn
  // down. This, not `touched`, is what the next build resumes: a shopper who
  // stopped the spin and then pressed Reset view asked for the turn back by
  // name, and an option change must not quietly overrule them. `touched` keeps
  // its own job (never re-showing the drag hint) - the two questions parted
  // company the moment Reset could restart the motion without clearing the
  // hint latch.
  spinning: boolean
  // The model's own animation as the shopper left it: whether the single toggle
  // was open (a cupboard's doors), or which click-to-open parts were. Re-applied
  // instantly by the next build, so adding a monitor with the door open swaps the
  // model with the door still open rather than shutting it on them. Only clips
  // the new file also carries are re-opened.
  animOpen: boolean
  partsOpen: string[]
  // When it was captured. A carry is only honoured moments after the capture -
  // the dispose-then-rebuild of an option change - so a client-side navigation
  // to a different product minutes later opens at the opening framing, not
  // wherever the last product happened to be left.
  at: number
}
let carriedView: CarriedView | null = null

// The carry, if it is fresh enough to be the other half of an option change. Not
// consumed on read: a rapid flick through options can cancel a build before it
// ever owns a disposer, and the next build still deserves the view.
function takeCarriedView(): CarriedView | null {
  if (carriedView && performance.now() - carriedView.at < 3000) return carriedView
  return null
}

// The fabric configurator's paints for the model on the stage: which named
// material to texture, with what and at what tile density. Optional - a viewer
// with no `fabric` prop behaves exactly as it always has. `realCm`/`scaleAxis`
// carry the product's true overall size (from the same configurator measurement
// that scales the weave), which the AR path uses to place the model at life size.
type FabricPaints = {
  slots: FabricBundle['slots']
  realCm?: number | null
  scaleAxis?: 'height' | 'width'
}

// How far one arrow-key press moves the view. Turn is coarser than tilt because a
// model is normally looked at from around its own eye level - going round it is the
// thing a shopper wants to do repeatedly, while tilting is a smaller correction - and
// both are large enough to make visible progress without a shopper having to hold a
// key down to get anywhere. Zoom is a ratio, not a step: a fixed distance would crawl
// when far out and overshoot when close in.
const KEY_TURN = Math.PI / 24
const KEY_TILT = Math.PI / 36
const KEY_ZOOM = 1.15

// How long to wait for a browser to volunteer a restored WebGL context before giving
// up on it and rebuilding from scratch. A context loss (a backgrounded tab on a phone,
// a GPU driver reset, another tab taking the last context) is followed by a
// 'webglcontextrestored' event on most browsers and on some, sometimes, by nothing at
// all. Rebuilding is the same work either way, so the timer costs nothing but a moment
// where the restore path would have been tidier.
const CONTEXT_RESTORE_TIMEOUT_MS = 1500

// How an admin screen takes a still of whatever is currently on the stage.
//
// A ref rather than a callback prop: the function has to reach into the build's
// own closure (the renderer, the scene and the camera all live there and nowhere
// else), and a ref is the one handle that can be filled in from inside a build
// and read from outside it without dragging the whole WebGL setup into React
// state. Null whenever there is no live build to capture from.
//
// It renders on demand and reads the canvas back synchronously, because that is
// the only moment the drawing buffer is guaranteed to still hold the picture -
// the browser clears it at the next composite. A viewer handed one of these also
// takes `preserveDrawingBuffer`, which makes the read safe rather than merely
// likely; the storefront passes no ref and pays nothing for it.
export type Viewer3dCapture = { current: (() => string | null) | null }

export function Viewer3d({ item, settings, fabric, fabricPending, captureRef }: { item: P3dItem; settings: P3dConfig; fabric?: FabricPaints; fabricPending?: boolean; captureRef?: Viewer3dCapture }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [status, setStatus] = useState<Status>('loading')
  // True while the repaint effect below is fetching and applying new fabric
  // textures onto the built model. Together with `fabricPending` (the parent's
  // "the resolved colours themselves are still on their way" - see PaintedStage)
  // it drives the material-loading skeleton over the stage, so a shopper who has
  // just picked a colour can see the viewer is working on it rather than
  // wondering whether the click took. The overlay's CSS delays its own
  // appearance, so a cached colour that lands in a frame or two never flashes it.
  const [painting, setPainting] = useState(false)
  // Bumped whenever the WebGL context is lost, which rebuilds the entire viewer onto a
  // brand new canvas element (see the `key` on the canvas below). A lost context takes
  // every geometry, texture and shader on the GPU with it, so there is nothing to
  // salvage and no half-measure worth attempting - and the carried view means the
  // shopper gets their angle and zoom back on the other side of it.
  const [generation, setGeneration] = useState(0)
  // The canvas and the WebGL context on it, as one identity. A context's
  // attributes are fixed the moment it is created - `canvas.getContext` ignores
  // them ever after - so anything renderer-level has to take a fresh canvas with
  // it rather than a fresh renderer over the old one. `generation` is a lost
  // context; `antialias` is the one renderer-level setting a live page can change,
  // which only ever happens in the admin's preview (a storefront's settings are
  // resolved server-side and fixed for the life of the page, so this string never
  // changes there). Everything keyed on the canvas keys on this.
  // `capture` joins them for the same reason antialias did: preserveDrawingBuffer
  // is fixed when the context is created and cannot be changed on a live one.
  const capturing = !!captureRef
  const rendererKey = `${generation}:${settings.antialias ? 'aa' : 'plain'}:${capturing ? 'keep' : 'drop'}`
  // Two separate latches, because the hint and the reset button ask different
  // questions. `touched` is "have they ever taken hold of this", and never goes
  // back - the drag hint has made its point and re-showing it would nag someone
  // who has already proved they know. `moved` is "is the view currently away
  // from where it started", which a reset genuinely undoes: the model is back to
  // its opening framing and turning again, so there is nothing left to reset and
  // the button has no reason to be on screen.
  const [touched, setTouched] = useState(false)
  const [moved, setMoved] = useState(false)
  // Whether the shopper has claimed the stage yet - one click or tap inside it, or
  // moving focus onto the canvas.
  //
  // Until they have, the wheel is NOT the viewer's: a shopper scrolling the product
  // page whose pointer happens to pass over the model had the page stop dead under
  // them and the model zoom instead, which is the single most disliked thing a 3D
  // embed does. So zoom is switched off on the controls until the stage is asked
  // for by name, and the pill in the corner says as much. Dragging is untouched -
  // a drag is already a deliberate act on the model and cannot be arrived at by
  // scrolling past.
  //
  // The ref shadows the state for the build effect, which reads it at build time
  // and must see the current answer rather than its own mount-time closure - a
  // model swap after the shopper has taken hold must not lock the wheel again.
  const [interactive, setInteractive] = useState(false)
  const interactiveRef = useRef(false)
  const claimStage = (): void => {
    if (interactiveRef.current) return
    interactiveRef.current = true
    setInteractive(true)
  }

  // Full viewport, not browser chrome: the stage goes fixed over the page while
  // the same canvas keeps running, so the shopper's angle and zoom survive the
  // enlargement. A spacer holds the gallery's height so the page does not jump.
  const [expanded, setExpanded] = useState(false)
  const [expandSpacer, setExpandSpacer] = useState<number | null>(null)
  const expandCloseRef = useRef<HTMLButtonElement>(null)
  // The stage's own parent element, made once here and MOVED between the gallery
  // and the full-screen backdrop rather than re-rendered into either.
  //
  // This is the whole trick, and the full-screen view was blank without it. Moving
  // the stage's JSX from the gallery into a portal moves it in the REACT tree, and
  // React answers that by unmounting the old DOM and mounting fresh DOM - a brand
  // new, never-drawn-into <canvas>. The WebGLRenderer, which is held in a ref and
  // so survives untouched, carries on rendering into the old canvas, now detached
  // from the document: every control drew, and the picture did not. The effects
  // that would rebuild onto the new canvas belong to this component, which never
  // unmounted, so none of them re-ran either.
  //
  // Portalling into a node whose identity NEVER changes keeps the React tree
  // perfectly still; the browser then carries the same canvas, the same live WebGL
  // context and the same angle and zoom across the move, because re-parenting an
  // element does not disturb either. This component is `ssr: false` at its import
  // (see Gallery3d), so there is no server render to mismatch.
  const [stageHost] = useState<HTMLDivElement | null>(() => {
    if (typeof document === 'undefined') return null
    const el = document.createElement('div')
    // display:contents - the host must not become a layout box of its own, or the
    // stage's height:100% would resolve against it instead of the gallery's slot.
    el.className = 'p3d-stage-host'
    return el
  })
  const stageSlotRef = useRef<HTMLDivElement>(null)
  const expandSlotRef = useRef<HTMLDivElement>(null)
  const [expandUrl, setExpandUrl] = useState(item.url)
  if (expandUrl !== item.url) {
    setExpandUrl(item.url)
    if (expanded) {
      setExpanded(false)
      setExpandSpacer(null)
    }
  }

  const closeExpanded = useCallback((): void => {
    setExpanded(false)
    setExpandSpacer(null)
  }, [])

  const openExpanded = (): void => {
    claimStage()
    const host = hostRef.current
    if (host) setExpandSpacer(host.offsetHeight)
    setExpanded(true)
  }

  useEffect(() => {
    if (!expanded) return
    expandCloseRef.current?.focus()
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeExpanded()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [expanded, closeExpanded])

  // Kept across renders so the repaint effect below can find the built model and
  // its currently-applied fabric textures without rebuilding the whole viewer. The
  // built model is reachable only inside build()'s closure otherwise, and a colour
  // change must not tear down the WebGL context to swap one map.
  const modelRef = useRef<Object3D | null>(null)
  const builtUrlRef = useRef<string | null>(null)
  // Mirrors builtUrlRef into state purely so the repaint effect re-runs the moment
  // the model finishes building. The fabric fetch can land WHILE the model is still
  // loading: the repaint effect fires then, finds no model yet and bails, and the
  // build's own first paint used the empty slots it was handed at mount. Without a
  // trigger tied to "model is now built", that mid-build paint is lost until the
  // next colour change - which is exactly the "fabric only shows after I change an
  // option" bug on the first, slow load of a model.
  const [builtUrl, setBuiltUrl] = useState<string | null>(null)
  // materialName -> the clone this viewer currently has on that slot, so a swap can
  // dispose the outgoing one (its own per-viewer GPU allocation) without touching
  // the shared master in the texture cache.
  const appliedRef = useRef<Map<string, Texture>>(new Map())
  // Every material this viewer has painted, texture slots and flat-colour ones alike.
  // Wider than appliedRef on purpose: that map holds only the slots with a Texture to
  // dispose, and a part painted a flat colour has none - but it has still been changed
  // from the file's own look and still has to be handed back when the configurator
  // stops having anything to say about it. See the revert pass in the repaint effect.
  const paintedRef = useRef<Set<string>>(new Set())

  // Set by build() once the camera, controls and pivot exist, and nulled on
  // dispose. Same reason as modelRef: those three live only inside build()'s
  // closure, and the Reset view button below needs a handle on them without
  // hoisting the whole WebGL setup into React state.
  const resetRef = useRef<(() => void) | null>(null)

  // The loaded model's own animation, if it ships one. Three facts, split because
  // they are wanted in three different places:
  //
  // animRef is the live toggle, which lives in build()'s closure like the camera
  // does. animClip is the name of the clip it drives, held in React state purely so
  // the control can exist at all - null means "this file carries no animation", and
  // that is the ONLY thing that decides whether a shopper sees the button. There is
  // no per-product setting and nothing here knows which product this is. animOpen is
  // where the toggle is heading, which is what the label and aria-pressed read.
  const animRef = useRef<AnimationToggle | null>(null)
  const [animClip, setAnimClip] = useState<string | null>(null)
  const [animOpen, setAnimOpen] = useState(false)

  // The press. The toggle reverses from wherever the model has got to, so mashing
  // this only ever changes which way the doors are travelling - it never jumps the
  // model, never queues a second run, and never leaves the label describing
  // something the model is not doing.
  const onAnimateClick = useCallback((): void => {
    const anim = animRef.current
    if (!anim) return
    // Read at press time rather than at build time: the preference can change under
    // a page that is already open, and asking costs nothing. Someone who has asked
    // for reduced motion still gets to open the doors - they just get the open
    // cupboard rather than a performance of it opening.
    const instant = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    setAnimOpen(anim.press(instant))
    // The jump-straight-there path moves the model without the loop ever seeing a
    // running clip, so nothing else would ask for the frame that shows it.
    invalidateRef.current?.()
  }, [])

  // The other shape a file's animation can take: parts that open one at a time, each
  // by clicking the part itself (see lib/three/clip-set.ts for the file contract). A
  // file opts in by marking a node with `extras.p3dClip`; one that does gets no stage
  // button for those clips, and the clicks are the control.
  //
  // partsRef is the live clip set, in build()'s closure like animRef. parts is what
  // the file says about its clips, in state because it decides whether the
  // accessible buttons exist at all. partsOpen is where each clip is heading, which
  // the buttons' labels and aria-pressed read. pressPartRef is the press itself,
  // set by build() because it also has to update the hover tag and ask for a frame.
  const partsRef = useRef<ClipSet | null>(null)
  const [parts, setParts] = useState<{ clips: ClipInfo[]; drawerCount: number } | null>(null)
  const [partsOpen, setPartsOpen] = useState<Record<string, boolean>>({})
  const pressPartRef = useRef<((clip: string) => void) | null>(null)
  // The little "Open" / "Close" tag that follows the mouse over a clickable part.
  // Positioned imperatively from the pointer handlers rather than through state, so a
  // mouse crossing the model does not re-render the viewer sixty times a second.
  const hoverTagRef = useRef<HTMLSpanElement | null>(null)

  // The live renderer. It belongs to the CANVAS rather than to the model on it, so
  // it is built once per canvas and reused by every model that follows - see the
  // build effect and the retire effect that pairs with it. Null before the first
  // build and after the canvas it was built on has gone.
  const rendererRef = useRef<ThreeRenderer | null>(null)

  // Which build owns the shared paint bookkeeping (appliedRef/paintedRef below).
  // Bumped by every run of the build effect; a build that finds the number has moved
  // on has been superseded and must not touch anything the newer one is using. This
  // is what stops a slow, abandoned build clearing the maps its replacement has
  // already started filling - and disposing the textures in them.
  const buildTokenRef = useRef(0)

  // The live controls, kept only so the wheel can be switched on the moment the
  // shopper claims the stage - same reason as rendererRef, rather than rebuilding
  // the whole WebGL context to change one boolean. Null between builds.
  const controlsRef = useRef<OrbitControls | null>(null)

  // Asks the render loop for one more frame. The loop only draws when something has
  // actually changed (see `needsRender` in build), so anything that changes what the
  // model looks like from OUTSIDE the loop - a brightness change, a fabric repaint -
  // has to say so or its change sits in the scene graph unseen. Null between builds.
  const invalidateRef = useRef<(() => void) | null>(null)

  // A stable signature of the paints, so the repaint effect fires on a colour change
  // (same model, new textures) but not on every parent render handing a fresh object.
  const fabricSignature = JSON.stringify(fabric?.slots ?? [])

  // Which AR route this device has for this model, decided once the viewer is up
  // (see the detection effect below). Null until decided, and null for good on a
  // device or model with no AR path - the button keys off it. 'webxr' renders in
  // our own canvas via an immersive-ar session; 'quicklook' hands a baked USDZ to
  // Apple AR Quick Look. See lib/three/ar.ts for the split.
  const [arKind, setArKind] = useState<ArKind>(null)
  // True while a WebXR session is starting or running, purely to keep the button
  // from being pressed twice into two overlapping sessions.
  const [arBusy, setArBusy] = useState(false)
  // The pre-baked USDZ for Apple AR Quick Look, as a blob URL sat waiting on the
  // anchor the shopper taps. Baked ahead of the tap and re-baked on a fabric
  // change (see the effect below), because Quick Look must be reached from a live
  // user activation and an export inside the click handler spends it. Null on any
  // device that is not using the Quick Look path.
  const [usdzUrl, setUsdzUrl] = useState<string | null>(null)
  // How the WebXR session parks and unparks the stage's own render loop. AR drives
  // frames through renderer.setAnimationLoop and owns renderer.xr, which cannot run
  // alongside the requestAnimationFrame loop build() sets up - so the loop is
  // parked before a session and unparked after. Set by build(), null between builds.
  const parkLoopRef = useRef<(() => void) | null>(null)
  const unparkLoopRef = useRef<(() => void) | null>(null)
  // A way to end a live AR session from outside its own promise, so a client-side
  // navigation away from the product page mid-session closes AR rather than tearing
  // the model out from under a running immersive session. Set by startWebXrAr while
  // a session is up, nulled when it ends.
  const arEnderRef = useRef<(() => void) | null>(null)

  // Surviving a lost WebGL context.
  //
  // A context is not the page's to keep. A phone that backgrounds the tab, a GPU driver
  // that resets, another tab opening enough contexts to push this one out - any of them
  // takes it away, and what the shopper is left with is a canvas frozen on its last
  // frame, or blank, with no way back short of reloading the page. It is the most
  // common way a working 3D viewer stops working, and it never happens on the machine
  // of whoever built it.
  //
  // preventDefault on the loss is what buys the chance of a restore at all: without it
  // the browser is entitled never to fire 'webglcontextrestored'. The restore itself
  // hands back a working context but NOT the geometry, textures or shaders that were on
  // it, so there is nothing to resume - the honest response is to build the whole thing
  // again, which bumping `generation` does. carriedView is captured by the dispose on
  // the way out, so the shopper's angle and zoom come back with it.
  //
  // Attached in an effect of its own rather than inside build(), so the listeners are on
  // the canvas before the first renderer exists and stay there across every rebuild.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let timer: ReturnType<typeof setTimeout> | null = null

    const rebuild = (): void => {
      if (timer !== null) { clearTimeout(timer); timer = null }
      setGeneration((n) => n + 1)
    }
    const onLost = (event: Event): void => {
      event.preventDefault()
      setStatus('loading')
      // Most browsers restore; some quietly do not. Rebuilding onto a fresh canvas
      // works either way, so the timer is the floor under the restore rather than a
      // race with it - whichever arrives first calls rebuild, and rebuild clears the
      // other.
      timer = setTimeout(rebuild, CONTEXT_RESTORE_TIMEOUT_MS)
    }

    canvas.addEventListener('webglcontextlost', onLost)
    canvas.addEventListener('webglcontextrestored', rebuild)
    return () => {
      if (timer !== null) clearTimeout(timer)
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', rebuild)
    }
    // Re-attached to each new canvas element the rebuild mounts.
  }, [rendererKey])

  useEffect(() => {
    const canvas = canvasRef.current
    const host = hostRef.current
    if (!canvas || !host) return

    let cancelled = false
    let frame: number | null = null
    let dispose: (() => void) | null = null
    let disposeShadow: (() => void) | null = null
    // This run's claim on the shared paint bookkeeping. A build that finds the
    // number has moved on has been superseded and leaves the newer one's state
    // alone - see buildTokenRef.
    const token = ++buildTokenRef.current
    const isCurrent = (): boolean => buildTokenRef.current === token
    setStatus('loading')
    // A different model url is a different file, and whatever the last one could do
    // this one has to carry for itself. Cleared on the way in rather than in dispose,
    // so a build that is superseded mid-load cannot leave a control on the stage
    // pointing at a toggle that no longer exists.
    animRef.current = null
    setAnimClip(null)
    setAnimOpen(false)
    partsRef.current = null
    pressPartRef.current = null
    setParts(null)
    setPartsOpen({})
    // Read here, synchronously after the previous viewer's dispose captured it -
    // the model load inside build() can take seconds, and the freshness window is
    // about the dispose-to-rebuild gap, not the download.
    const carried = takeCarriedView()
    // A carried view carries its latches too: the shopper who dragged the old model
    // has still dragged (no re-showing the hint), and a view away from its opening
    // framing still deserves the Reset button.
    setTouched(carried?.touched ?? false)
    setMoved(carried?.moved ?? false)

    async function build(): Promise<void> {
      const three = await import('three')
      const { Scene, PerspectiveCamera, WebGLRenderer, Color, AnimationMixer, Clock, Spherical, Vector3 } = three
      const { OrbitControls: Orbit } = await import('three/examples/jsm/controls/OrbitControls.js')
      // One renderer per canvas, not one per model.
      //
      // This used to build a fresh WebGLRenderer on every model change, which is
      // the same canvas element every time - and `canvas.getContext` hands back the
      // context that canvas ALREADY has, ignoring the attributes asked for. So an
      // option change stood a second three renderer up over the first one's live
      // context, and a third over that, and so on: twenty-three of them over one
      // context in a single measured visit. three does not support that. Retiring
      // one of them runs `bindingStates.dispose()` (which unbinds the vertex array
      // another may be drawing with) and `programCache.dispose()` against the shared
      // context, while the survivor's own state cache carries on believing nothing
      // happened - which is a frame or two of whatever the driver has lying about,
      // and the model appearing to flicker to something wrong and back.
      //
      // Reusing the renderer also means the studio environment (a PMREM render, and
      // not cheap) is generated once per canvas instead of once per option change.
      // The renderer is retired with its canvas instead - see the effect below.
      //
      // Stood up BEFORE the model is fetched, not after. A browser that cannot make a
      // WebGL context at all throws here, and finding that out first means the shopper
      // is handed straight back to the photographs instead of first downloading a
      // model file that could never have been drawn. It also means this renderer, not
      // a throwaway one, answers the KTX2 capability check the parse below asks.
      let renderer = rendererRef.current
      if (!renderer) {
        try {
          renderer = new WebGLRenderer({ canvas: canvas!, alpha: true, antialias: settings.antialias, preserveDrawingBuffer: capturing })
        } catch (error) {
          // No WebGL here at all (a blocklisted driver, WebGL2 switched off, hardware
          // acceleration unavailable). Rethrown to the .catch that hands the stage back
          // to the photographs; noted first so the preload stops fetching models too.
          markWebglUnavailable()
          throw error
        }
        // Lend this context to the KTX2 transcoder's one-off capability check, so it does
        // not open a WebGL context of its own to ask a question this one can answer.
        warmKtx2Support(renderer)
        rendererRef.current = renderer
      }

      const model = await loadModel(item.url, item.format)
      if (cancelled) return

      // pixelRatioCap caps DOWNWARD (never above the device's own ratio);
      // superSampling then multiplies UP, letting the viewer render above screen
      // resolution and downsample. That is what tames the fabric-weave shimmer a
      // 1x monitor otherwise shows when the model is small on screen - MSAA and
      // anisotropy do not, since this is shaded-surface aliasing, not silhouette
      // or grazing-angle. superSampling defaults to 1, so this stays identical to
      // the old single line until the owner turns it up.
      //
      // Set on every build rather than only on the one that made the renderer:
      // idempotent, and it keeps a reused renderer exactly where a fresh one would
      // have started.
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, settings.pixelRatioCap) * settings.superSampling)

      // This build's own fabric paint clones, held here until the build is past the
      // point where it can still be superseded. They used to go straight into the
      // shared refs, so a build abandoned mid-paint cleared the maps its replacement
      // had already begun filling and disposed the textures in them - a live viewer
      // losing the very colours it had just painted.
      const localApplied = new Map<string, Texture>()
      const localPainted = new Set<string>()

      // Everything a superseded or failed build hands back. The renderer is
      // deliberately NOT in here: it belongs to the canvas and outlives every model
      // that passes over it. Nor is the model's geometry or its file textures -
      // those belong to the cached master (see disposeModel).
      const abandon = (): void => {
        disposeShadow?.()
        disposeShadow = null
        for (const [name, tex] of localApplied) {
          // Only if the map still holds OUR clone: a newer build may have painted
          // the same slot already, and that one is not ours to take away.
          if (appliedRef.current.get(name) === tex) appliedRef.current.delete(name)
          tex.dispose()
        }
        if (isCurrent()) {
          for (const name of localPainted) paintedRef.current.delete(name)
          if (modelRef.current === model) { modelRef.current = null; builtUrlRef.current = null }
        }
        localApplied.clear()
        localPainted.clear()
        disposeModel(model)
      }

      // A throw partway (addLights, frameModel, addShadowCatcher, or a machine that
      // loses its context) leaves this build with no `dispose` for the cleanup to
      // call, so it hands its own work back here and rethrows to the .catch that
      // sets "failed".
      try {
        // NoToneMapping is the renderer's own default and matches how this viewer
        // has always drawn; the other two are the curves a model authored elsewhere
        // was likely previewed through. Exposure only means anything under a curve.
        const toneMap = {
          none: three.NoToneMapping,
          aces: three.ACESFilmicToneMapping,
          neutral: three.NeutralToneMapping,
        }[settings.toneMapping]
        renderer.toneMapping = toneMap
        renderer.toneMappingExposure = settings.exposure

        const scene = new Scene()
        const keyLight = await addLights(scene, renderer, settings)
        if (cancelled) { abandon(); return }
        // The pivot, not the model: frameModel centres the model inside it, so
        // OrbitControls' target (the origin) is the middle of the model rather
        // than whatever point its file happened to be authored around.
        const pivot = await frameModel(scene, model)
        if (cancelled) { abandon(); return }
        // Filter textures at the GPU's best, or a fine weave washes to a flat
        // colour the moment the surface tilts away from the camera - which, on a
        // model that turns, is most of the time. Needs the renderer for its ceiling.
        applyMaxAnisotropy(model, renderer)

        // The configurator's fabric slots, painted onto the freshly built model. A
        // later colour change on the same model url is handled in place by the
        // effect below; this first paint is also the one a headrest switch rebuilds
        // through, since that changes the model url and re-runs this effect.
        //
        // applyFabricPaint waits on the swatch itself, which on a cold cache is a
        // network round trip - so the shopper has whole seconds in which to change
        // their mind here. Checked on every pass rather than only at the end.
        for (const slot of fabric?.slots ?? []) {
          const tex = await applyFabricPaint(model, slot)
          if (tex) localApplied.set(slot.materialName, tex)
          localPainted.add(slot.materialName)
          if (cancelled) { abandon(); return }
        }

        if (cancelled) { abandon(); return }
        // Past the point where this build can be quietly dropped: its paints become
        // the viewer's, and the repaint effect can find the model.
        for (const [name, tex] of localApplied) appliedRef.current.set(name, tex)
        for (const name of localPainted) paintedRef.current.add(name)
        modelRef.current = model
        builtUrlRef.current = item.url
        // Wakes the repaint effect now the model exists, so a fabric fetch that
        // landed mid-build (repaint fired, found no model, bailed) gets painted the
        // moment building finishes rather than waiting for the next colour change.
        if (!cancelled) setBuiltUrl(item.url)

        // Transparent lets the page's own background through (the default, and why
        // this suits every theme untold); a colour paints behind the model; the
        // environment shows the studio the model is lit by, softly blurred so a
        // reflective product's reflections have somewhere to come from.
        if (settings.background === 'colour') {
          // data-theme is the site's own light/dark verdict (it can override the OS
          // preference), so that's the truth to follow rather than matchMedia direct.
          const isDark = document.documentElement.getAttribute('data-theme') === 'dark'
          scene.background = new Color(isDark ? settings.backgroundColourDark : settings.backgroundColour)
        } else if (settings.background === 'environment') {
          scene.background = scene.environment
          scene.backgroundBlurriness = 0.3
        }

        // Shadows are the stage's alone (see addShadowCatcher). Off by default, and
        // torn down with the rest below.
        if (settings.shadowsEnabled) {
          disposeShadow = await addShadowCatcher(scene, renderer, keyLight, model, {
            softness: settings.shadowSoftness,
            opacity: settings.shadowOpacity,
          })
          // In camera-orbit mode nothing in the WORLD ever moves - only the camera
          // does, and a shadow map lives in the light's view, not the camera's - so
          // the map is baked once here and the per-frame shadow pass saved. In spin
          // mode the map stays LIVE: the model is the thing that turns, and with the
          // light and the floor fixed the shadow cannot travel - it stays anchored
          // under the model while its silhouette follows the turning shape, which is
          // what a real object turning on a surface does. (v0.1.24 had this inverted:
          // it froze the map for spin mode, which anchored the shadow by petrifying
          // its shape - the outline never followed the model round.)
          //
          // autoUpdate false stops the per-frame render; needsUpdate true buys exactly
          // one, which the first frame below spends (three clears the flag itself).
          if (!settings.spinModel) {
            renderer.shadowMap.autoUpdate = false
            renderer.shadowMap.needsUpdate = true
          }
          // The last await before `dispose` exists. Without this check a shopper who
          // changed option during it left a build that went on to start its own
          // render loop and attach its own controls to a canvas the next build was
          // already using - two loops drawing two models into one canvas, which is
          // the flicker between models nobody could reproduce on demand.
          if (cancelled) { abandon(); return }
        }

        const camera = new PerspectiveCamera(settings.fieldOfView, 1, 0.1, 100)
        camera.position.set(0, 0.8, 4.5)

        const controls: OrbitControls = new Orbit(camera, canvas!)
        // Damping is what makes a drag feel like turning an object rather than
        // scrubbing a slider; it needs controls.update() every frame, which the
        // loop below does.
        controls.enableDamping = true
        controls.dampingFactor = settings.dampingFactor
        controls.enablePan = settings.enablePan
        // The wheel belongs to the page until the shopper claims the stage (see
        // `interactive` above). Read off the ref so a rebuild - a model swap on an
        // option change - keeps the wheel they have already earned.
        controls.enableZoom = interactiveRef.current
        controlsRef.current = controls
        // Bounded so a shopper cannot lose the model: zoomed through it, or pushed
        // so far away it becomes a dot they then have to hunt for. Both are easy to
        // do by accident on a trackpad and neither has an obvious way back.
        controls.minDistance = settings.minDistance
        controls.maxDistance = settings.maxDistance

        // Re-apply the view the previous model was torn down under, AFTER the
        // controls are constructed: OrbitControls saved the default framing above,
        // so Reset view still means the opening view, not the carried one. The
        // next controls.update() clamps the carried distance into this build's
        // own min/max, so a settings change between builds cannot strand the
        // camera out of bounds.
        if (carried) {
          camera.position.set(carried.position.x, carried.position.y, carried.position.z)
          controls.target.set(carried.target.x, carried.target.y, carried.target.z)
          pivot.rotation.y = carried.pivotY
          controls.update()
        }

        // Two kinds of viewer, picked by spinModel. Off (the historic default): the
        // camera does everything - auto-rotate orbits it, and a drag swings it round
        // a still model. On: the MODEL is the thing that turns, idle or dragged,
        // while the camera, the light and the floor hold still - which is what keeps
        // the shadow anchored to the floor while the model turns within it. For that
        // to hold under a drag too, a horizontal drag must NOT orbit the camera:
        // orbiting moves the whole world in view, shadow and floor included, which
        // reads as the shadow travelling round with the model - the exact complaint
        // spin mode exists to fix. So the azimuth is locked to where it starts and
        // horizontal drag is re-pointed at the pivot below; vertical tilt, zoom and
        // pan stay the camera's.
        const spinMode = settings.spinModel
        if (spinMode) {
          const azimuth = controls.getAzimuthalAngle()
          controls.minAzimuthAngle = azimuth
          controls.maxAzimuthAngle = azimuth
        }

        // The site owner's choice, but a shopper who asked their system for less
        // movement still overrides it - reduced motion is theirs to set, not the
        // owner's to switch off. Only the IDLE motion is gated: a drag is the
        // shopper's own hand, and motion they cause is theirs to cause.
        const wantsMotion =
          settings.autoRotate && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        // An option change resumes whatever the idle motion was DOING when the
        // old viewer went: still spinning (never touched, or touched then Reset)
        // carries on; stopped stays stopped. Keyed on the carry's `spinning`,
        // not `touched` - a shopper who pressed Reset view asked for the turn
        // back, and swapping a headrest is no reason to take it away again.
        const resumesIdle = carried ? carried.spinning : true
        // The one-off turn, rather than the endless one. Both are "idle motion" and
        // only one of them can be running, so everything below that starts the
        // continuous turn is gated against this.
        const nudgeStyle = settings.autoRotateStyle === 'nudge'
        controls.autoRotate = wantsMotion && !nudgeStyle && !spinMode && resumesIdle
        controls.autoRotateSpeed = settings.autoRotateSpeed
        // Per-frame turn for the model-spin path, matched to OrbitControls' own
        // auto-rotation step so both modes read at the same speed for a given
        // autoRotateSpeed.
        const spinStep = ((2 * Math.PI) / 60 / 60) * settings.autoRotateSpeed
        let idleSpin = wantsMotion && !nudgeStyle && spinMode && resumesIdle

        // The nudge itself: the model turns through autoRotateSweep once, eased in
        // and out so it reads as a gesture rather than as a motor being switched on
        // and off, and then holds still for good. Driven here rather than through
        // OrbitControls' own auto-rotation because the same tween has to serve both
        // viewer kinds - the pivot in spin mode, the camera's azimuth otherwise -
        // and because a sweep needs a finish line, which a rate has no notion of.
        const nudgeSweep = (settings.autoRotateSweep * Math.PI) / 180
        // Armed when the stage first comes into view (see the IntersectionObserver
        // below), not at build: a viewer that nudges while it is still below the
        // fold has spent the frames and made its point to nobody.
        let nudgeRunning = false
        // Whether this viewer's one nudge has been handed out. The observer that arms
        // it now stays connected for the whole life of the viewer (it is also what
        // parks the loop when the stage scrolls away), so without this a shopper
        // scrolling the gallery in and out of view would get the sweep again each
        // time - a model that twitches every time it is looked at, rather than one
        // that introduced itself once.
        let nudgeSpent = false
        let nudgeElapsed = 0
        // How much of the sweep the tween has already handed out, so each frame
        // applies the difference rather than an absolute angle - which is what lets
        // it drive a relative orbit and a pivot that a drag may also have moved.
        let nudgeApplied = 0
        // Plain booleans shadowing the touched/moved state, because dispose() below
        // captures the view for the NEXT build and React state read from this
        // closure would be frozen at its mount-time value.
        let latchTouched = carried?.touched ?? false
        let latchMoved = carried?.moved ?? false

        // The loop below draws a frame only when something has actually changed, and
        // this is how everything says so. OrbitControls' own 'change' event covers every
        // camera move it makes itself - a drag, a wheel, each step of an auto-rotation
        // and the whole tail of a damped glide - so the great majority of the viewer
        // needs no further thought. What is left is the handful of things that move the
        // model or its materials without going through the camera: the spin-mode pivot,
        // a resize, an arrow key, a brightness change, a fabric repaint.
        let needsRender = true
        const invalidate = (): void => { needsRender = true }
        invalidateRef.current = invalidate
        controls.addEventListener('change', invalidate)

        // Taking hold of the model, by whatever means - a pointer, or an arrow key.
        // Stops the idle motion, since it fights a shopper trying to look at one corner;
        // only Reset view brings it back, and that is them asking for it by name. Trips
        // both latches, so the drag hint goes and the Reset button appears.
        const takeHold = (): void => {
          controls.autoRotate = false
          idleSpin = false
          // Mid-nudge counts: a shopper who grabbed the model while it was turning
          // has taken the demonstration off our hands, and finishing the sweep under
          // their finger would be the viewer arguing with them.
          nudgeRunning = false
          latchTouched = true
          latchMoved = true
          setTouched(true)
          setMoved(true)
        }
        controls.addEventListener('start', takeHold)

        // The drag half of spin mode: horizontal pointer movement turns the pivot
        // (the camera's azimuth being locked above), scaled so a drag across the
        // stage's full height is one whole turn - the same ratio OrbitControls uses
        // for its own orbit, so the model under the finger feels like the camera
        // used to. A release hands the last frame's motion to the loop as velocity,
        // decayed by the same damping factor the controls use, so a flick glides
        // and settles rather than stopping dead.
        let dragPointer: number | null = null
        let dragLastX = 0
        let spinVelocity = 0
        const onPointerDown = (e: PointerEvent): void => {
          // A second finger is a pinch, and a non-left mouse button is OrbitControls'
          // pan or dolly: hand those to the controls, and stop steering the model so
          // neither jiggles the spin.
          if (!e.isPrimary || e.button !== 0) { dragPointer = null; return }
          takeHold()
          dragPointer = e.pointerId
          dragLastX = e.clientX
          spinVelocity = 0
        }
        const onPointerMove = (e: PointerEvent): void => {
          if (dragPointer !== e.pointerId) return
          const turn = (2 * Math.PI * (e.clientX - dragLastX)) / Math.max(host!.clientHeight, 1)
          dragLastX = e.clientX
          pivot.rotation.y += turn
          spinVelocity = turn
          // The pivot is not the camera, so OrbitControls has nothing to say about it.
          invalidate()
        }
        const onPointerEnd = (e: PointerEvent): void => {
          if (dragPointer === e.pointerId) dragPointer = null
        }
        if (spinMode) {
          // OrbitControls captures the pointer on this same canvas when a drag
          // starts, so the move and up events keep arriving here even when the
          // pointer leaves the stage mid-drag.
          canvas!.addEventListener('pointerdown', onPointerDown)
          canvas!.addEventListener('pointermove', onPointerMove)
          canvas!.addEventListener('pointerup', onPointerEnd)
          canvas!.addEventListener('pointercancel', onPointerEnd)
        }

        // Turning the model without a pointer.
        //
        // OrbitControls has a keyboard mode of its own, and it is the wrong one twice
        // over: its arrow keys PAN rather than orbit, and it wants to listen on the
        // window, which would eat the arrow keys a shopper is using to scroll the
        // product page. So the keys are handled here, on the focused canvas only, and
        // they do what the pointer does - turn, tilt, zoom - because a shopper who
        // cannot use a mouse wants to see round the back of the chair for exactly the
        // same reason as one who can.
        //
        // The maths is deliberately the public OrbitControls surface (its target, its
        // distance and angle limits) plus a Spherical of our own, rather than a reach
        // into its internals: a viewer that silently stopped responding to the keyboard
        // after a three upgrade is precisely the sort of thing nobody notices.
        const spherical = new Spherical()
        const offset = new Vector3()

        // Move the camera round its target. Both angles are clamped to the same limits
        // OrbitControls enforces, so a key cannot reach anywhere a drag could not, and
        // makeSafe keeps it off the poles where the up-vector degenerates.
        const orbitBy = (deltaTheta: number, deltaPhi: number): void => {
          offset.copy(camera.position).sub(controls.target)
          spherical.setFromVector3(offset)
          spherical.theta += deltaTheta
          spherical.phi = Math.min(
            controls.maxPolarAngle,
            Math.max(controls.minPolarAngle, spherical.phi + deltaPhi),
          )
          spherical.makeSafe()
          camera.position.copy(controls.target).add(offset.setFromSpherical(spherical))
          camera.lookAt(controls.target)
        }

        // Horizontal keys follow the same rule the drag does: in spin mode the MODEL
        // turns and the camera's azimuth stays pinned, so the shadow stays put on the
        // floor; otherwise the camera goes round a still model.
        const turnBy = (delta: number): void => {
          if (spinMode) pivot.rotation.y += delta
          else orbitBy(delta, 0)
        }

        // A ratio rather than a step, and clamped to the same near and far bounds the
        // wheel is, so the keyboard cannot lose the model somewhere a pointer could not.
        const dollyBy = (factor: number): void => {
          offset.copy(camera.position).sub(controls.target)
          const distance = Math.min(
            controls.maxDistance,
            Math.max(controls.minDistance, offset.length() * factor),
          )
          camera.position.copy(controls.target).add(offset.setLength(distance))
        }

        const onKeyDown = (event: KeyboardEvent): void => {
          // A modified arrow key belongs to the browser or the operating system - back
          // and forward, word-wise movement, a screen reader's own navigation. Shift is
          // deliberately NOT in that list: on most keyboard layouts `+` IS shift and
          // minus, so filtering it out would have quietly removed half the zoom.
          if (event.metaKey || event.ctrlKey || event.altKey) return

          // Reset first, and on its own: it clears the "moved" latch, so running the
          // takeHold below afterwards would set it straight back and leave the button
          // on screen offering to undo nothing.
          if (event.key === 'Home') {
            event.preventDefault()
            resetRef.current?.()
            return
          }

          let acted = true
          switch (event.key) {
            case 'ArrowLeft': turnBy(-KEY_TURN); break
            case 'ArrowRight': turnBy(KEY_TURN); break
            case 'ArrowUp': orbitBy(0, -KEY_TILT); break
            case 'ArrowDown': orbitBy(0, KEY_TILT); break
            case '+': case '=': dollyBy(1 / KEY_ZOOM); break
            case '-': case '_': dollyBy(KEY_ZOOM); break
            default: acted = false
          }
          if (!acted) return
          // Only now the key is one of ours, so an unrelated key still reaches the page
          // - Tab moves on, and a shopper can still type into the page behind.
          event.preventDefault()
          takeHold()
          invalidate()
        }
        canvas!.addEventListener('keydown', onKeyDown)

        // Puts the viewer back to how it opened - framing AND motion, since the
        // opening view is a turning one and a model left dead still would only
        // be half of what was asked for.
        //
        // OrbitControls saved the camera's position and target when it was
        // constructed - which is after the camera.position.set above, so its
        // saved state IS the opening framing - and reset() restores both and
        // clears the damping mid-flight, so a click during a glide does not
        // fight the leftover motion. It fires 'change', not 'start', so it
        // cannot trip the latches above and undo what we set here.
        //
        // In spin mode the model itself carries the turn, so the camera reset
        // alone would leave it facing wherever it was dragged to - the pivot and
        // any leftover flick velocity have to go back too. Both are no-ops in
        // camera-orbit mode, where nothing in the world ever moves.
        //
        // The idle turn resumes through the same wantsMotion the build opened
        // with, so a shopper who asked their system for reduced motion still
        // gets a still model back: reset means "how it was for me", not "how it
        // was for someone else".
        resetRef.current = () => {
          controls.reset()
          pivot.rotation.y = 0
          spinVelocity = 0
          controls.autoRotate = wantsMotion && !nudgeStyle && !spinMode
          idleSpin = wantsMotion && !nudgeStyle && spinMode
          // The opening view is a turning one, so on a nudge viewer "how it opened"
          // includes the nudge - and unlike the first time, there is no waiting for
          // the stage to come into view: the shopper is looking straight at it, they
          // just pressed the button on it.
          nudgeRunning = wantsMotion && nudgeStyle
          nudgeSpent = true
          nudgeElapsed = 0
          nudgeApplied = 0
          latchMoved = false
          setMoved(false)
          // Not left to controls.reset()'s own 'change' event, which in spin mode may
          // never fire: there, a drag turns the PIVOT and leaves the camera where it
          // was, so resetting the camera to a position it is already at moves nothing
          // OrbitControls has an opinion about - while `pivot.rotation.y = 0` above has
          // just turned the model back to its front. On a viewer with the idle turn off
          // (reduced motion, or the owner's choice) nothing else would ask for a frame,
          // and the model would sit at the angle it was dragged to until something
          // unrelated woke it.
          invalidate()
        }

        // The stage is square-ish but sized by shop's layout, so the canvas follows
        // the box rather than the other way round - a fixed size here would letterbox
        // on one theme and overflow on another.
        const resize = (): void => {
          const { clientWidth: w, clientHeight: h } = host!
          if (w === 0 || h === 0) return
          renderer.setSize(w, h, false)
          camera.aspect = w / h
          camera.updateProjectionMatrix()
          // A resized drawing buffer is cleared, so a still model on a viewer that is
          // not currently drawing would go blank until something else woke it.
          invalidate()
        }
        resize()
        const observer = new ResizeObserver(resize)
        observer.observe(host!)

        // Nothing is drawn, and nothing turns, while the shopper is not actually
        // looking at this viewer.
        //
        // Two ways to not be looking at it, and the browser only handles one of them.
        // A tab moved to the background stops receiving animation frames of its own
        // accord, so the loop below simply stops being called and picks up where it
        // left off on the shopper's return - that half is free, and has always worked.
        // The half the browser has no opinion about is a viewer scrolled off the
        // screen of a tab that is very much in front: a product page whose gallery has
        // been scrolled past keeps turning a model into a canvas nobody can see, for
        // as long as the shopper reads the description below it. That is the endless
        // turn's real cost, and it is paid entirely for nothing.
        //
        // So the loop is parked outright when the stage leaves the viewport and
        // restarted when it comes back. Parked, not merely told to skip its render:
        // the point is to stop asking for frames at all. Nobody can be mid-drag on a
        // viewer that is off screen, so there is no motion to preserve across it - and
        // the clock is re-based on the way back in, so neither the nudge nor a model's
        // own animation jumps to catch up on time nobody watched pass.
        let onScreen = true
        const setOnScreen = (visible: boolean): void => {
          if (visible === onScreen) return
          onScreen = visible
          if (!visible) {
            if (frame !== null) cancelAnimationFrame(frame)
            frame = null
            return
          }
          lastFrameAt = performance.now()
          // The drawing buffer may have been cleared while parked, so the first frame
          // back is always drawn rather than skipped as unchanged.
          invalidate()
          if (frame === null) loop(lastFrameAt)
        }

        // The nudge waits for the same first sight. A product page whose gallery sits
        // below the fold on a phone would otherwise spend its sweep while the shopper
        // is still reading the title, and arrive at a model that has already done its
        // one trick.
        const armNudge = (): void => {
          // Not if they have already taken hold of it - a shopper who dragged the
          // model while it was off screen (keyboard focus, a deep link) has said
          // everything the nudge was going to.
          if (latchTouched || nudgeSpent) return
          nudgeSpent = true
          nudgeRunning = true
          invalidate()
        }
        const wantsNudge = wantsMotion && nudgeStyle && resumesIdle

        let seen: IntersectionObserver | null = null
        if (typeof IntersectionObserver === 'undefined') {
          // No observer to ask: the viewer stays awake as it always did, and the nudge
          // goes now rather than never.
          if (wantsNudge) armNudge()
        } else {
          seen = new IntersectionObserver((entries) => {
            const visible = entries.some((entry) => entry.isIntersecting)
            if (visible && wantsNudge) armNudge()
            setOnScreen(visible)
          }, { threshold: 0 })
          seen.observe(host!)
        }

        // A file that ships its own animation gets a control: pressed, the model
        // plays the clip forward and stays in its final pose; pressed again, the same
        // clip runs backwards to where it started. This is the file's motion, not
        // ours - nothing here knows what moves or how far, so a cupboard whose doors
        // open and a desk with a rising column both work with no code between them.
        //
        // The ONLY thing that decides whether there is a control is whether the
        // loaded GLB carries clips. Not a product setting, not this product's id: a
        // plain model has no button, no mixer and no extra work per frame.
        //
        // Deliberately NOT gated on wantsMotion (the idle turn's setting, and the
        // reduced-motion preference with it) as the old self-playing loop was. This
        // is motion the shopper asked for by pressing a button rather than motion the
        // page decided to show them, so the preference is honoured by jumping to the
        // end pose instead of by taking the control away - see onAnimateClick.
        const mixer = model.animations.length > 0 ? new AnimationMixer(model) : null
        // Which of the two controls the file asks for. Marked click targets anywhere in
        // it mean parts that open one at a time by clicking them; no markers means
        // today's single button driving every clip together.
        const clickToOpen = mixer !== null && hasClickTargets(model)
        const anim = mixer && !clickToOpen
          ? createAnimationToggle({ mixer, clips: model.animations, loopOnce: three.LoopOnce })
          : null
        const partSet = mixer && clickToOpen
          ? createClipSet({ mixer, root: model, clips: model.animations, loopOnce: three.LoopOnce })
          : null
        if (anim) {
          animRef.current = anim
          setAnimClip(anim.clipName)
          setAnimOpen(false)
          // How far back a shopper may pull the camera is the owner's setting, and
          // they tuned it against the product as it sits on the shelf. An open
          // cupboard is a physically bigger object than the same cupboard shut -
          // two doors standing out sideways is most of its width again - so that
          // ceiling, which framed the closed model perfectly well, stops short with
          // the doors half out of frame and nothing left to scroll.
          //
          // So the ceiling is raised by however much bigger the model ACTUALLY gets,
          // measured in its end pose rather than guessed at with a multiplier: doors
          // grow it sideways, a rising desk column grows it upwards, and a sliding
          // drawer grows it towards the shopper. Same reading answers all three, and
          // a file whose clip barely moves anything gets no change at all.
          //
          // Proportional to the owner's own number rather than replacing it, so a
          // site that deliberately keeps its viewer on a short leash keeps it. The
          // cap is for the pathological file that flings a door into the next
          // postcode; three times is already a very open cupboard.
          // The bounding SPHERE, not the longest side. How far back the camera has
          // to be is set by the model's radius about its middle, and on a tall
          // product the longest side is the height both shut and open - so a
          // wardrobe whose doors swing a foot out either side would have measured as
          // not having grown at all, and kept the ceiling that crops them. The
          // radius grows whichever direction the movement goes in.
          const radius = (): number => {
            // setFromObject refreshes the world matrices of the model and everything
            // under it, which is exactly what the animation has just moved.
            const box = new three.Box3().setFromObject(model)
            return box.getBoundingSphere(new three.Sphere()).radius
          }
          const shut = radius()
          const open = anim.sampleOpenPose(radius)
          // A degenerate or unmeasurable model leaves the ceiling exactly where the
          // owner put it - the same "leave it alone rather than render NaN" rule
          // frameModel follows.
          const growth = shut > 0 && Number.isFinite(shut) && Number.isFinite(open)
            ? Math.min(3, Math.max(1, open / shut))
            : 1
          controls.maxDistance = settings.maxDistance * growth
          // After the measuring above, which puts the clip back where it found it.
          if (carried?.animOpen) setAnimOpen(anim.press(true))
        }

        // Click-to-open parts.
        let hoverClip: string | null = null
        const hideHoverTag = (): void => {
          hoverClip = null
          canvas!.style.cursor = ''
          const tag = hoverTagRef.current
          if (tag) tag.hidden = true
        }
        let onPartPointerDown: ((e: PointerEvent) => void) | null = null
        let onPartPointerUp: ((e: PointerEvent) => void) | null = null
        let onPartPointerMove: ((e: PointerEvent) => void) | null = null
        if (partSet) {
          partsRef.current = partSet
          setParts({ clips: partSet.clips, drawerCount: partSet.drawerCount })
          setPartsOpen({})

          // The zoom ceiling, as for the single toggle above, but measured on the widest
          // poses a shopper can actually reach (see reachablePoses): in a group only one
          // clip is open at once, so opening every drawer together would overstate the
          // room an open cabinet needs, while two ungrouped doors CAN both be open.
          const radius = (): number => {
            const box = new three.Box3().setFromObject(model)
            return box.getBoundingSphere(new three.Sphere()).radius
          }
          const shut = radius()
          let open = shut
          for (const pose of reachablePoses(partSet.clips)) open = Math.max(open, partSet.sampleOpenPose(pose, radius))
          const growth = shut > 0 && Number.isFinite(shut) && Number.isFinite(open)
            ? Math.min(3, Math.max(1, open / shut))
            : 1
          controls.maxDistance = settings.maxDistance * growth

          // The parts the shopper had open on the model this one replaces, landed on
          // instantly (see CarriedView.partsOpen).
          if (carried && carried.partsOpen.length > 0) {
            const names = new Set(partSet.clips.map((c) => c.name))
            for (const name of carried.partsOpen) if (names.has(name) && !partSet.isOpen(name)) partSet.press(name, true)
            setPartsOpen(Object.fromEntries(partSet.clips.map((c) => [c.name, partSet.isOpen(c.name)])))
          }

          // Every clickable part's node, so a hover raycasts against a few handles
          // rather than the whole model on every mouse move. A handle hit is then
          // confirmed against the whole model (see partUnder), so a handle round the
          // back of the cabinet cannot be clicked through it.
          const targets: Object3D[] = []
          model.traverse((node) => { if (typeof node.userData?.p3dClip === 'string') targets.push(node) })
          const raycaster = new three.Raycaster()
          const ndc = new three.Vector2()
          // An object hidden anywhere up its chain draws nothing, so it must not catch
          // a click either - three's raycast does not check visibility for us.
          const isShown = (o: Object3D): boolean => {
            for (let n: Object3D | null = o; n; n = n.parent) if (!n.visible) return false
            return true
          }
          // Glass does not stop a click: a part behind a see-through pane (the light
          // inside a phone booth, seen through its door) is still the thing being
          // pointed at. See-through means a blended material or one that transmits
          // light (frosted glass); everything else occludes as before.
          const seeThrough = (o: Object3D): boolean => {
            const mats = (o as Object3D & { material?: unknown }).material
            const list = (Array.isArray(mats) ? mats : [mats]) as Array<{ transparent?: boolean; transmission?: number; opacity?: number } | undefined>
            return list.length > 0 && list.every((m) => !!m && (m.transmission ?? 0) > 0.01 || (!!m && m.transparent === true && (m.opacity ?? 1) < 0.99))
          }
          const firstShownHit = (roots: Object3D[]): Object3D | null => {
            for (const hit of raycaster.intersectObjects(roots, true)) if (isShown(hit.object) && !seeThrough(hit.object)) return hit.object
            return null
          }
          const partUnder = (e: PointerEvent): string | null => {
            const rect = canvas!.getBoundingClientRect()
            if (rect.width === 0 || rect.height === 0) return null
            ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1)
            raycaster.setFromCamera(ndc, camera)
            const candidate = clipForHit(firstShownHit(targets), model)
            if (!candidate) return null
            return clipForHit(firstShownHit([model]), model) === candidate ? candidate : null
          }

          // The tag beside the cursor: "Open" or "Close", for the part under it.
          const showHoverTag = (clip: string, e: PointerEvent): void => {
            hoverClip = clip
            canvas!.style.cursor = 'pointer'
            const tag = hoverTagRef.current
            const rect = host!.getBoundingClientRect()
            if (!tag) return
            tag.textContent = hoverLabel(partSet.isOpen(clip), clip)
            tag.style.transform = `translate(${Math.round(e.clientX - rect.left + 14)}px, ${Math.round(e.clientY - rect.top + 16)}px)`
            tag.hidden = false
          }

          pressPartRef.current = (clip: string) => {
            // Read per press, as onAnimateClick does: the preference can change under
            // an open page. A reduced-motion click lands on the end pose, and so does
            // the drawer it closes.
            const instant = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
            partSet.press(clip, instant)
            setPartsOpen(Object.fromEntries(partSet.clips.map((c) => [c.name, partSet.isOpen(c.name)])))
            // Flips under a still mouse straight away, rather than on its next move.
            const tag = hoverTagRef.current
            if (tag && hoverClip !== null) tag.textContent = hoverLabel(partSet.isOpen(hoverClip), hoverClip)
            invalidate()
          }

          // A click, not a drag: the press is only a click if the pointer barely moved
          // between down and up, so turning the model never opens a drawer by
          // accident. Touch follows the same rule - a tap is a click, a swipe is not.
          const CLICK_SLOP_PX = 6
          let downId: number | null = null
          let downX = 0
          let downY = 0
          onPartPointerDown = (e) => {
            // Anything pressed ends the hover: a drag to orbit is starting, or a click
            // is about to change what the tag would say.
            hideHoverTag()
            if (!e.isPrimary || e.button !== 0) { downId = null; return }
            downId = e.pointerId
            downX = e.clientX
            downY = e.clientY
          }
          onPartPointerUp = (e) => {
            if (downId !== e.pointerId) return
            downId = null
            if (Math.hypot(e.clientX - downX, e.clientY - downY) > CLICK_SLOP_PX) return
            const clip = partUnder(e)
            if (!clip) return
            pressPartRef.current?.(clip)
            if (e.pointerType !== 'touch') showHoverTag(clip, e)
          }
          onPartPointerMove = (e) => {
            // Mouse and pen only: touch has no hover, and the accessible buttons cover
            // it. Nothing while a button is held - that is a drag, not a hover.
            if (e.pointerType === 'touch' || e.buttons !== 0) return
            const clip = partUnder(e)
            if (clip) showHoverTag(clip, e)
            else if (hoverClip !== null) hideHoverTag()
          }
          canvas!.addEventListener('pointerdown', onPartPointerDown)
          canvas!.addEventListener('pointerup', onPartPointerUp)
          canvas!.addEventListener('pointermove', onPartPointerMove)
          canvas!.addEventListener('pointerleave', hideHoverTag)
          controls.addEventListener('start', hideHoverTag)
        }
        // Real elapsed time, not a per-frame constant: a dropped frame on a slow
        // device should cost smoothness, not leave the socket travelling in slow
        // motion against the clock the file was authored to.
        const clock = mixer ? new Clock() : null

        // Draws only when there is something new to draw.
        //
        // A model sitting still - no idle turn, no animation, nobody touching it - was
        // being redrawn sixty times a second regardless, which on a product page is a
        // GPU running flat out to produce sixty identical pictures. That is a real cost
        // to a shopper on a phone, in battery and in heat, and it is paid for the whole
        // time the page is open rather than for the moment they are looking. The rAF
        // loop itself stays - it is nearly free, and it is what notices that something
        // has changed - but the render inside it is now earned rather than assumed.
        //
        // Everything that can change the picture sets `needsRender`: OrbitControls'
        // 'change' event (every camera move it makes, dragged, wheeled, auto-rotated or
        // damped), the two branches below, the resize, the arrow keys, the brightness
        // effect and the fabric repaint. A model with an animation, or with the idle
        // turn still running, therefore renders every frame exactly as before - nothing
        // that moves has been slowed down, only what does not move has stopped being
        // redrawn.
        let lastFrameAt = performance.now()
        const loop = (now: number): void => {
          frame = requestAnimationFrame(loop)
          // Real elapsed milliseconds, so the nudge takes the same second and a half
          // on a phone dropping frames as it does on a desktop holding sixty. Clamped
          // because a backgrounded tab resumes with an enormous gap, and a nudge that
          // teleports through its whole sweep on the first frame back is not a nudge.
          const elapsed = Math.min(now - lastFrameAt, 100)
          lastFrameAt = now
          // The animation, driven by this loop's own delta rather than by a timer:
          // a clip that advanced on setInterval would keep travelling while the tab
          // was throttled and arrive somewhere the shopper never watched it reach.
          //
          // The clock is read every frame whether or not the clip is moving, so the
          // press that sets it off gets a real frame's delta rather than however long
          // the model had been sitting there. The draw is NOT: a model parked at
          // either end of its travel asks for nothing, which is what keeps an
          // animated product as cheap per frame as a plain one until it is used.
          if (anim && clock) {
            // Clamped for the same reason `elapsed` is: the clock keeps running while
            // the loop is parked (a backgrounded tab, a stage scrolled out of view),
            // and handing the mixer half a minute in one go would fast-forward the
            // clip to wherever it had got to unwatched instead of resuming it.
            if (anim.update(Math.min(clock.getDelta(), 0.1))) invalidate()
          }
          // The click-to-open parts, on the same clamped clock and the same rule: a
          // set with every part at rest asks for no frame at all.
          if (partSet && clock) {
            if (partSet.update(Math.min(clock.getDelta(), 0.1))) invalidate()
          }
          // The model-spin path: the idle turn, or the glide left over from a drag.
          // The light and the shadow-catcher plane are scene-level and never move,
          // so the live shadow map keeps the shadow anchored on the floor while its
          // silhouette follows the model turning above it.
          if (idleSpin) {
            pivot.rotation.y += spinStep
            invalidate()
          } else if (dragPointer === null && Math.abs(spinVelocity) > 0.0001) {
            pivot.rotation.y += spinVelocity
            spinVelocity *= 1 - settings.dampingFactor
            invalidate()
          }
          // The nudge, in whichever of the two viewer kinds this is: the model turns
          // on its pivot in spin mode, and otherwise the camera goes round it, which
          // is the same pair of answers the drag and the arrow keys already give. The
          // step is the difference between where the eased curve says the sweep should
          // be now and how much of it has already been handed out, so a frame lost
          // costs smoothness and never the finishing angle.
          if (nudgeRunning) {
            const next = nudgeStep({ elapsed: nudgeElapsed, applied: nudgeApplied }, elapsed, nudgeSweep)
            nudgeElapsed = next.state.elapsed
            nudgeApplied = next.state.applied
            if (spinMode) pivot.rotation.y += next.turn
            else orbitBy(next.turn, 0)
            invalidate()
            // Done, and done for good: nothing sets this again bar Reset view.
            if (next.done) nudgeRunning = false
          }
          // Called every frame regardless: damping settles over several frames after a
          // drag ends, and it is this call that both advances it and reports the move
          // through 'change'. It costs nothing on a still viewer.
          controls.update()
          if (!needsRender) return
          needsRender = false
          renderer.render(scene, camera)
        }
        loop(lastFrameAt)
        setStatus('ready')
        // Tells the strip this file is good, which un-greys its thumbnail if an
        // earlier attempt at it failed (see lib/model-failures.ts).
        markModelLoaded(item.url)

        // How an AR session borrows the renderer. WebXR drives its own frames and
        // owns renderer.xr, so the stage's requestAnimationFrame loop has to stop
        // first (park) and start again when AR ends (unpark) - two loops rendering
        // the one renderer would fight over it. Unpark re-bases the clock and asks
        // for a frame, and only restarts the loop if the stage is actually on
        // screen, so it does not resurrect a loop the IntersectionObserver parked.
        // A still of the stage exactly as it stands. Drawn first rather than
        // trusting whatever the last frame left behind: the loop only renders when
        // something has changed, so a model sitting still has not been drawn for
        // some time and the buffer's contents are nobody's business but the
        // compositor's.
        if (captureRef) {
          captureRef.current = () => {
            renderer.render(scene, camera)
            return canvas!.toDataURL('image/png')
          }
        }

        parkLoopRef.current = () => {
          if (frame !== null) { cancelAnimationFrame(frame); frame = null }
        }
        unparkLoopRef.current = () => {
          lastFrameAt = performance.now()
          invalidate()
          if (frame === null && onScreen) loop(lastFrameAt)
        }

        dispose = () => {
          // Captured first, while the camera, target and pivot still hold the view
          // the shopper was looking at. The next build (same component on a model
          // swap, or a fresh mount across the painted/unpainted boundary) picks it
          // up, so the viewing angle and zoom survive an option change.
          carriedView = {
            position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
            target: { x: controls.target.x, y: controls.target.y, z: controls.target.z },
            pivotY: pivot.rotation.y,
            touched: latchTouched,
            moved: latchMoved,
            // Either mode's idle motion counts; a drag mid-flight has already
            // set both to false, so a shopper holding the model as the swap
            // lands does not get it snatched into a spin.
            spinning: controls.autoRotate || idleSpin || nudgeRunning,
            animOpen: anim?.isOpen() ?? false,
            partsOpen: partSet ? partSet.clips.filter((c) => !c.support && partSet.isOpen(c.name)).map((c) => c.name) : [],
            at: performance.now(),
          }
          if (frame !== null) cancelAnimationFrame(frame)
          // The mixer holds bindings to this model's nodes and three caches them
          // per root, so a shopper flicking between variations would otherwise
          // leave one live binding set per model behind the disposed geometry.
          mixer?.stopAllAction()
          mixer?.uncacheRoot(model)
          animRef.current = null
          if (onPartPointerDown) canvas!.removeEventListener('pointerdown', onPartPointerDown)
          if (onPartPointerUp) canvas!.removeEventListener('pointerup', onPartPointerUp)
          if (onPartPointerMove) canvas!.removeEventListener('pointermove', onPartPointerMove)
          canvas!.removeEventListener('pointerleave', hideHoverTag)
          controls.removeEventListener('start', hideHoverTag)
          hideHoverTag()
          partsRef.current = null
          pressPartRef.current = null
          observer.disconnect()
          // Connected for the whole life of the viewer: it is what parks the loop when
          // the stage scrolls out of view and restarts it when it comes back.
          seen?.disconnect()
          canvas!.removeEventListener('keydown', onKeyDown)
          if (spinMode) {
            canvas!.removeEventListener('pointerdown', onPointerDown)
            canvas!.removeEventListener('pointermove', onPointerMove)
            canvas!.removeEventListener('pointerup', onPointerEnd)
            canvas!.removeEventListener('pointercancel', onPointerEnd)
          }
          controls.removeEventListener('change', invalidate)
          controls.removeEventListener('start', takeHold)
          controls.dispose()
          invalidateRef.current = null
          controlsRef.current = null
          disposeShadow?.()
          disposeShadow = null
          scene.remove(pivot)
          // This viewer's own fabric clones, freed before the model they hang off.
          // The masters they were cloned from stay in the shared texture cache.
          for (const tex of appliedRef.current.values()) tex.dispose()
          appliedRef.current.clear()
          // Cleared with them: the model these names refer to is about to be disposed,
          // and the next build clones fresh materials at the file's own look.
          paintedRef.current.clear()
          localApplied.clear()
          localPainted.clear()
          modelRef.current = null
          builtUrlRef.current = null
          resetRef.current = null
          parkLoopRef.current = null
          unparkLoopRef.current = null
          if (captureRef) captureRef.current = null
          // The renderer and its environment stay: they belong to the canvas, and the
          // next model is about to be drawn with them. They go when the canvas does -
          // see the retire effect below.
          disposeModel(model)
        }
      } catch (err) {
        // Reached only when build threw before assigning `dispose`, so the cleanup
        // cannot free any of this - do it here. Idempotent enough to be safe: a
        // shadow that was never added leaves disposeShadow null, and three's
        // dispose() calls tolerate being the last thing to touch a resource.
        //
        // The renderer is left standing on purpose. It is the canvas's, not this
        // build's, and throwing it away would take the context with it - which on a
        // transient failure (one model that will not parse) costs the shopper the
        // whole viewer rather than one model.
        if (isCurrent()) {
          invalidateRef.current = null
          controlsRef.current = null
          if (captureRef) captureRef.current = null
        }
        abandon()
        throw err
      }
    }

    // A failure is reported beyond this viewer as well: on a product page the strip
    // answers it by handing the stage back to the photograph and greying the
    // model's thumbnail (see lib/model-failures.ts and Gallery3dThumbs).
    build().catch(() => {
      if (cancelled) return
      setStatus('failed')
      markModelFailed(item.url)
    })

    return () => { cancelled = true; dispose?.() }
    // settings is resolved server-side and constant for the life of the page, so
    // it is read at build time rather than watched: adding the object to the deps
    // would rebuild the whole viewer on every parent render (a fresh object each
    // time), and it never changes without a reload that remounts this anyway.
    // fabric is read here for the FIRST paint only; a colour change on the same
    // model is handled by the repaint effect below without rebuilding the context,
    // and a model change (headrest) alters item.url, which does re-run this.
    // rendererKey changes only when the canvas itself is replaced - a lost WebGL
    // context, or an antialias change in the admin preview - which rebuilds
    // everything onto the fresh canvas React mounts for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.url, item.format, rendererKey])

  // Retiring the renderer, and with it the WebGL context.
  //
  // Declared after the build effect on purpose: React runs cleanups in declaration
  // order, so the build has already taken its model, shadow and controls down by the
  // time this runs. It fires only when the CANVAS goes - a lost context bumping
  // `generation`, or the viewer unmounting because the shopper picked a photograph -
  // and never on a model change, which is the whole point of reusing the renderer.
  //
  // disposeRenderer, not renderer.dispose(): three's own dispose keeps the WebGL
  // context, and a page that quietly banks one context per teardown eventually has
  // the browser force-lose the oldest live one to make room. See load-model.ts.
  useEffect(() => {
    return () => {
      const renderer = rendererRef.current
      if (!renderer) return
      rendererRef.current = null
      disposeRenderer(renderer)
    }
  }, [rendererKey])

  // Brightness, pushed straight at the live renderer rather than rebuilt.
  //
  // The build effect above deliberately ignores `settings`, which is right for
  // the storefront - the settings are fixed for the life of the page there. The
  // admin's brightness preview is the one place they do move, and a slider drag
  // that tore down the WebGL context and re-downloaded the model on every step
  // would be no preview at all. Exposure is a single renderer property and the
  // animation loop redraws every frame, so setting it here shows up on the next
  // one. Inert wherever the value never changes.
  useEffect(() => {
    if (!rendererRef.current) return
    rendererRef.current.toneMappingExposure = settings.exposure
    // The loop no longer redraws a still model of its own accord, so a slider drag on a
    // model nobody is touching would otherwise change nothing anyone could see.
    invalidateRef.current?.()
  }, [settings.exposure])

  // Repaint the fabric slots in place when the colours change but the model does
  // not - the whole point of the configurator: a seat-colour change must not tear
  // down and rebuild the WebGL context. Runs only once the model for the current
  // url is built (modelRef set), and does nothing on a model change, which the
  // build effect above already handles by rebuilding and painting in build().
  useEffect(() => {
    const model = modelRef.current
    // Not built yet, or built for a different url (a rebuild is mid-flight and will
    // paint the new colours itself) - leave it to the build effect.
    if (!model || builtUrlRef.current !== item.url) return
    let cancelled = false
    const applied = appliedRef.current
    const painted = paintedRef.current

    // Parts this viewer painted that the new variation says nothing about, handed back
    // to the file's own finish before anything else happens.
    //
    // The resolver drops a slot it cannot settle - an option value carrying no swatch
    // picture, a part not coloured on this combination - and the loop below only walks
    // the slots it is given, so a dropped one was simply never revisited and kept the
    // OUTGOING variation's texture. On Deskwell's Eclipse XL Plus that showed as a
    // chair back still in the previous fabric after the shopper changed seat colour to
    // one whose only back option had no picture behind it: not a missing colour but a
    // wrong one, and a combination not even sold. Reverting shows what an unconfigured
    // part has always shown.
    //
    // Synchronous and ahead of the texture fetches, so the stale colour goes at the
    // moment of the click rather than after a round trip, and deliberately outside the
    // `cancelled` guard below: handing a material back is right whether or not this run
    // goes on to paint anything, and a superseded run's own revert costs one frame.
    const wanted = new Set((fabric?.slots ?? []).map((slot) => slot.materialName))
    for (const materialName of painted) {
      if (wanted.has(materialName)) continue
      resetFabricPaint(model, materialName)
      // This viewer's clone for that slot, freed with the paint it belonged to.
      applied.get(materialName)?.dispose()
      applied.delete(materialName)
      painted.delete(materialName)
      invalidateRef.current?.()
    }

    ;(async () => {
      // The skeleton goes up before the first await and comes down in the
      // `finally`, so it covers the texture fetches exactly. A superseded run
      // (colour changed again mid-fetch) clears it on its way out and the newer
      // run raises it again in the same breath - React batches the pair, so the
      // overlay never blinks between them.
      if ((fabric?.slots ?? []).length > 0) setPainting(true)
      try {
        for (const slot of fabric?.slots ?? []) {
          // The texture is fetched BEFORE the cancelled check, not inside
          // applyFabricPaint alone: applyFabricPaint stamps the material the moment
          // its await resolves, so a slow fetch for a colour the shopper has since
          // left could land after the newer colour's near-instant cached paint and
          // stamp the stale texture over it. Warming the cache first turns the
          // stamp itself near-synchronous, and the cancelled check between the two
          // stops the superseded run before it can touch the material.
          // A flat-colour slot has no texture to warm; the paint below is synchronous
          // for it either way.
          if (slot.textureUrl) await prefetchTexture(slot.textureUrl)
          if (cancelled) return
          const tex = await applyFabricPaint(model, slot)
          if (cancelled) { tex?.dispose(); continue }
          const previous = applied.get(slot.materialName)
          if (previous && previous !== tex) previous.dispose()
          painted.add(slot.materialName)
          if (tex) applied.set(slot.materialName, tex)
          // Per slot rather than once at the end: a repaint of several materials then
          // shows each as it lands, instead of all of them on whichever frame happens to
          // follow the last. The loop draws nothing on its own now, so without this a
          // colour change on a still model would sit in the scene graph unseen.
          invalidateRef.current?.()
        }
      } finally {
        setPainting(false)
      }
    })()
    return () => { cancelled = true }
    // Keyed on the paints' signature AND builtUrl: item.url is read inside as a
    // guard, not a trigger, so a model change does not fire this (the build effect
    // owns that). builtUrl fires it once when the model finishes building, catching
    // a fabric fetch that resolved mid-build. A fresh `fabric` object each render is
    // why the signature string, not the object, is the dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fabricSignature, builtUrl])

  // Hand the wheel over the moment the shopper claims the stage. Pushed straight at
  // the live controls rather than rebuilt, for the same reason brightness is: it is
  // one boolean, and tearing down a WebGL context to change it would be absurd.
  // `builtUrl` is in the deps so a claim that lands while a model is still loading
  // is applied again once the controls actually exist.
  useEffect(() => {
    const controls = controlsRef.current
    if (controls) controls.enableZoom = interactive
  }, [interactive, builtUrl, rendererKey])

  // Which AR route this device has, decided once when the viewer mounts and
  // re-decided if the owner's AR toggle changes. Pure device capability - it does
  // not depend on the model or its format (AR exports the rendered scene, not the
  // uploaded file), so it neither waits on the build nor re-runs per model. Gated
  // on arEnabled here so a switched-off owner never even probes.
  useEffect(() => {
    let cancelled = false
    // Off resolves to null down the same async path rather than a synchronous
    // setState in the effect body - a sync setState here would risk a cascading
    // re-render and the linter rightly flags it.
    const probe = settings.arEnabled ? detectArSupport() : Promise.resolve<ArKind>(null)
    probe.then((kind) => { if (!cancelled) setArKind(kind) })
    return () => { cancelled = true }
  }, [settings.arEnabled])

  // Pre-bake the Quick Look USDZ, and re-bake it when the fabric changes, so the
  // anchor the shopper taps always carries a URL for the look currently on the
  // stage. Only on the Quick Look path, only once the model is built, and each new
  // bake revokes the one it replaces. builtUrl fires it when the model finishes;
  // fabricSignature fires it on every colour change, exactly as the repaint effect.
  //
  // CRUCIALLY it waits for the paint to settle. A fabric change starts an async
  // repaint (see the repaint effect - it fetches textures, then stamps them), and
  // baking the moment the signature changes snapshots the model BEFORE the new
  // material lands, so the USDZ carried the old or unpainted look - "materials from
  // the options don't show in AR". Gating on `painting`/`fabricPending` means the
  // bake fires only once both are false: the model is fully painted with the current
  // colours, and the re-run when they clear is what does the real bake.
  useEffect(() => {
    if (arKind !== 'quicklook') return
    if (painting || fabricPending) return
    const model = modelRef.current
    if (!model || builtUrlRef.current !== item.url) return
    let cancelled = false
    let made: string | null = null
    // The product's true size when the configurator has measured it (realCm along
    // its scale axis), else the owner's global longest-side guess. This is what puts
    // a boardroom table on the floor table-sized rather than at a default metre.
    const sizing = {
      realMetres: fabric?.realCm ? fabric.realCm / 100 : null,
      axis: fabric?.scaleAxis ?? 'height',
      fallbackMetres: settings.arRealWorldMetres,
    } as const
    bakeUsdzUrl(model, sizing)
      .then((url) => {
        if (cancelled) { URL.revokeObjectURL(url); return }
        made = url
        setUsdzUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return url })
      })
      .catch(() => { /* A model USDZExporter cannot bake leaves the button off. */ })
    return () => { cancelled = true; if (made) { URL.revokeObjectURL(made); setUsdzUrl(null) } }
    // arRealWorldMetres is read for the bake but does not belong in the deps: it is
    // fixed for the life of a storefront page like the rest of settings, and the
    // admin preview does not surface the AR button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arKind, fabricSignature, builtUrl, item.url, painting, fabricPending, fabric?.realCm, fabric?.scaleAxis])

  // Launch WebXR AR. Quick Look needs none of this - it is a plain anchor tap in
  // the markup - so this handler is the immersive path only: park the stage loop,
  // run the session to its end, then unpark. Errors (a declined camera prompt, a
  // device that offers immersive-ar but not hit-test) leave the stage untouched.
  const onWebXrClick = async (): Promise<void> => {
    const renderer = rendererRef.current
    const model = modelRef.current
    if (!renderer || !model || arBusy) return
    setArBusy(true)
    parkLoopRef.current?.()
    try {
      await startWebXrAr(renderer, model, {
        realMetres: fabric?.realCm ? fabric.realCm / 100 : null,
        axis: fabric?.scaleAxis ?? 'height',
        fallbackMetres: settings.arRealWorldMetres,
        registerEnd: (end) => { arEnderRef.current = end },
      })
    } catch {
      /* Nothing to show: the session never took, and the stage is as it was. */
    } finally {
      arEnderRef.current = null
      unparkLoopRef.current?.()
      setArBusy(false)
    }
  }

  // End any live AR session if the viewer unmounts under it - a client-side
  // navigation away from the product page mid-session would otherwise dispose the
  // model while the immersive session still holds it. Revoke a waiting USDZ too.
  useEffect(() => {
    const revoke = (): void => setUsdzUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return null })
    return () => { arEnderRef.current?.(); revoke() }
  }, [])

  // Put the stage where it belongs for the current state - see stageHost above for
  // why this is a DOM move and not a re-render. Layout effect, not a plain one, so
  // it lands in the same frame as the class change that resizes the stage.
  useLayoutEffect(() => {
    if (!stageHost) return
    const parent = expanded ? expandSlotRef.current : stageSlotRef.current
    if (!parent || stageHost.parentNode === parent) return
    parent.appendChild(stageHost)
    // The loop only draws when something asks it to, and a canvas that has just
    // changed size (or been re-parented while parked off screen) has nothing on it
    // worth compositing. Ask for a frame in the new home.
    unparkLoopRef.current?.()
    invalidateRef.current?.()
  }, [expanded, stageHost])

  // Whether the model on the stage right now can open. Hoisted because the stage
  // needs to know as well as the button does: the animation control holds the
  // bottom-right corner, so Reset view steps up out of its way (see the CSS).
  const showAnimate = status === 'ready' && animClip !== null

  const stage = (
    // onPointerDown rather than onClick: a claim should land on the way DOWN, so
    // the very press that starts a drag also hands over the wheel, and a tap that
    // never becomes a click still counts. `gated` is what lifts the AR button clear
    // of the pill sharing its corner.
    <div
      className={`p3d-stage${interactive ? '' : ' gated'}${expanded ? ' p3d-stage-expanded' : ''}${showAnimate ? ' p3d-has-animation' : ''}`}
      ref={hostRef}
      onPointerDown={claimStage}
      {...(expanded ? { role: 'dialog', 'aria-modal': true, 'aria-label': '3D model, full screen' } : {})}
    >
      {/* Focusable, and labelled with what it is and how it works, because a canvas
          tells assistive technology nothing on its own and the controls up to now were
          a pointer or nothing at all.
          No role is claimed: `img` would read more cleanly but is a lie about something
          the shopper can operate, and `application` would hand every key on the keyboard
          to this canvas. Worth being straight about the limit, since it is not one this
          markup can fix - a screen reader in browse mode takes the arrow keys for its
          own navigation before the page sees them, so the keys below serve sighted
          keyboard users and alternative-input devices rather than screen reader users,
          who still reach every photograph in the strip below by the usual means.
          `key` remounts the element outright whenever the context itself has to be
          replaced (a lost one, or a renderer-level setting change in the admin
          preview), so the new renderer gets a genuinely fresh context rather than
          inheriting whatever state the old one left behind. A model change does NOT
          replace it: the renderer is reused, which is what keeps the picture on
          screen while the next model loads. */}
      <canvas
        key={rendererKey}
        ref={canvasRef}
        className="p3d-stage-canvas"
        tabIndex={0}
        // Tabbing onto the canvas claims the stage too: a keyboard shopper has
        // asked for it as plainly as a click, and the arrow and zoom keys are no
        // use to them behind a gate they have no pointer to open.
        onFocus={claimStage}
        aria-label="3D model of this product. Use the arrow keys to turn it, plus and minus to zoom, and Home to return to the opening view."
      />
      {status === 'loading' && <p className="p3d-note">Loading the 3D model…</p>}
      {status === 'failed' && (
        <p className="p3d-note">
          This 3D model could not be loaded. The product&rsquo;s photographs are still in the strip below.
        </p>
      )}
      {/* The material-loading skeleton: a soft shimmer across the stage and a pill
          saying so, shown while a freshly picked colour's textures are being fetched
          and painted (`painting`), or while the resolved colours themselves are still
          on their way from the server (`fabricPending`). The model stays visible and
          draggable underneath - the old colour holding on IS the design (see
          PaintedStage) - so this is an overlay, not a replacement. Its CSS delays its
          own appearance a beat, so a colour served from cache never flashes it.
          role="status" lets a screen reader hear the wait end without the pill ever
          taking focus. */}
      {status === 'ready' && (painting || fabricPending) && (
        <div className="p3d-material-wait" role="status">
          <span className="p3d-material-pill">
            <span className="p3d-material-spinner" aria-hidden="true" />
            Loading material…
          </span>
        </div>
      )}
      {/* Says the thing that is not discoverable: that this picture can be
          dragged. Goes the moment they do it, having made its point.
          Which of the two shows is left to CSS rather than decided here, because the
          question is "did they arrive by keyboard", and :focus-visible is the only
          thing that actually knows - a React onFocus fires just as readily on a mouse
          click, which would have told someone mid-drag to try the arrow keys. The
          keyboard version stays up the whole time the canvas is focused: a keyboard
          user lands on this by tabbing rather than by noticing it, so it is doing more
          work here than the drag hint ever does, and it leaves with the focus. */}
      {status === 'ready' && (
        <span className="p3d-hint p3d-hint-keys">Arrow keys to turn · + and − to zoom</span>
      )}
      {/* Only once the wheel is actually the viewer's: before that the line would
          promise a scroll-zoom the stage is deliberately refusing, and the gate pill
          below is the message instead. */}
      {status === 'ready' && interactive && !touched && (
        <span className="p3d-hint p3d-hint-drag">Drag to turn · scroll to zoom</span>
      )}
      {/* The gate, in words: the stage is not taking the wheel until it is asked.
          Goes for good on the first press, which is also what hands the wheel over
          (see `interactive`), leaving the corner to the Reset view button. */}
      {status === 'ready' && !interactive && (
        <span className="p3d-interact">Click to interact</span>
      )}
      {/* The way back from a view the shopper has turned, zoomed or panned
          themselves into and cannot easily undo by hand. It appears only once
          they have actually moved something - on an untouched model it would be
          offering to undo nothing - and goes again the moment it is used. Sits
          above the hint, which is centred and can reach under it on a narrow
          stage. */}
      {/* Held back while the gate pill is up so the two are never on the stage
          together: the pill is the one instruction that matters at that point, and
          Reset view returns as soon as the shopper has claimed the stage. (A
          pointer can only trip `moved` by claiming the stage first anyway; this
          covers the keyboard, where focus and the first arrow key can arrive in
          the same breath.) */}
      {status === 'ready' && interactive && moved && (
        <button type="button" className="p3d-reset" onClick={() => resetRef.current?.()}>
          Reset view
        </button>
      )}
      {/* The model's own open/close control, and the only thing that puts it here is
          the loaded file carrying an animation clip. Bottom-right, beside the rest of
          the stage chrome rather than on some new surface of its own.
          The button's text IS its accessible name and it changes with the state, so
          a screen reader hears what pressing it will do next; aria-pressed carries
          the state itself. The wording lives in lib/animation-labels so a site can
          name a mechanism of its own without touching the viewer. */}
      {showAnimate && animClip !== null && (
        <button type="button" className="p3d-animate" onClick={onAnimateClick} aria-pressed={animOpen}>
          {animationLabel(animClip, animOpen)}
        </button>
      )}
      {/* Click-to-open parts. The clicks themselves are invisible to a keyboard and
          to a screen reader, so every part also gets a real button here, kept in step
          with the mouse through partsOpen. Out of sight until something inside takes
          focus, so a mouse shopper sees a clean stage and a keyboard one sees the row
          the moment they tab into it - unless some clip has no click target at all,
          in which case these are its only control and stay on screen. */}
      {status === 'ready' && parts !== null && (
        <div
          className={`p3d-parts${parts.clips.some((c) => !c.clickable && !c.support) ? ' p3d-parts-shown' : ''}`}
          role="group"
          aria-label="Open and close parts of the model"
        >
          {/* A support clip (one a part needs played first - a table turning over before
              a leg folds) is a step, not a part: it plays on the part's behalf. */}
          {parts.clips.filter((clip) => !clip.support).map((clip) => {
            const isOpen = partsOpen[clip.name] === true
            return (
              <button
                key={clip.name}
                type="button"
                className="p3d-part"
                aria-pressed={isOpen}
                onClick={() => pressPartRef.current?.(clip.name)}
              >
                {partLabel(clip, parts.drawerCount, isOpen)}
              </button>
            )
          })}
        </div>
      )}
      {/* The tag that follows the mouse over a clickable part. aria-hidden: it is for
          sighted mouse users, and a screen reader has the buttons above instead.
          Shown, moved and worded by the pointer handlers in build(). */}
      <span ref={hoverTagRef} className="p3d-hover-tag" aria-hidden="true" hidden />
      {/* "View in your room": shown only where the device has a working AR path for
          this model and the owner has left AR on. Two shapes behind one look. The
          WebXR path is a real button that starts an immersive session in this very
          canvas. The Quick Look path is an <a rel="ar">, because Apple only opens
          AR from a genuine tap on such an anchor with its href already set - hence
          the pre-baked usdzUrl, and hence the button appearing only once it exists.
          The <img> child is Apple's requirement, not decoration; the visible label
          is its sibling. */}
      {status === 'ready' && settings.arEnabled && arKind === 'webxr' && (
        <button type="button" className="p3d-ar" onClick={() => void onWebXrClick()} disabled={arBusy}>
          <ArIcon />
          <span>View in your room</span>
        </button>
      )}
      {status === 'ready' && settings.arEnabled && arKind === 'quicklook' && usdzUrl && (
        <a className="p3d-ar" rel="ar" href={usdzUrl}>
          {/* eslint-disable-next-line @next/next/no-img-element -- Apple AR Quick Look requires a literal <img> child inside a rel="ar" anchor; next/image emits a wrapper that breaks the launch */}
          <img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" alt="" aria-hidden="true" className="p3d-ar-img" />
          <ArIcon />
          <span>View in your room</span>
        </a>
      )}
      {status === 'ready' && !expanded && (
        <button type="button" className="p3d-expand-open" onClick={openExpanded} aria-label="View full screen">
          <ExpandIcon />
        </button>
      )}
      {expanded && (
        <button
          type="button"
          ref={expandCloseRef}
          className="p3d-expand-close"
          onClick={closeExpanded}
          aria-label="Close full screen"
        >
          <CloseIcon />
        </button>
      )}
    </div>
  )

  return (
    <>
      {/* The backdrop is the full-screen slot as well as the sheet of colour: the
          stage host is appended INTO it while expanded (see the layout effect
          above), so the stage sits above the backdrop's own background without
          having to escape a stacking context it is not inside. Deliberately not
          aria-hidden - it is the dialog's ancestor, and hiding it would hide the
          dialog from assistive technology along with it. */}
      {expanded && typeof document !== 'undefined' && createPortal(
        <div className="p3d-expand-backdrop" ref={expandSlotRef} />,
        document.body,
      )}
      <div className="p3d-stage-wrap">
        {expanded && expandSpacer != null && (
          <div className="p3d-stage-spacer" style={{ height: expandSpacer }} aria-hidden />
        )}
        {/* Empty to React, and that is the point: the stage host is appended here
            by hand, so React never has to reconcile a child it did not put there. */}
        <div className="p3d-stage-slot" ref={stageSlotRef} />
      </div>
      {stageHost && createPortal(stage, stageHost)}
    </>
  )
}

// The AR button's glyph: a cube in outline, matched to the button's text colour
// via currentColor so it reads on both the light and dark chrome without a second
// token. Marked hidden from assistive tech - the button's own text says what it is.
function ArIcon() {
  return (
    <svg className="p3d-ar-icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 2 3 7v10l9 5 9-5V7z" />
      <path d="M3 7l9 5 9-5" />
      <path d="M12 12v10" />
    </svg>
  )
}

function ExpandIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M8 3H3v5M16 3h5v5M16 21h5v-5M8 21H3v-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}
