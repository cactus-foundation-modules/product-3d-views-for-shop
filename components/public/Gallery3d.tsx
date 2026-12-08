'use client'

// The browser halves of shop's `shop.gallery-media` point: extra thumbnails in the
// product gallery's strip, and the viewer that takes over the stage when one is
// picked. Shop hands us its own class names and we render into them, so a 3D
// thumbnail is styled by the layout it sits in - the shopper sees one strip, not
// ours bolted next to shop's.
//
// Both components are handed to shop as props across the RSC boundary, which is
// exactly why they carry their own 'use client' boundary - see the contract note
// in modules/shop/lib/gallery-media.ts.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { previewModelProductId, visibleItems } from '@/modules/product-3d-views-for-shop/lib/visible-items'
import { asked, freshHold, mayLead, showing, type StageHold } from '@/modules/product-3d-views-for-shop/lib/stage-hold'
import { useModelContext } from '@/modules/product-3d-views-for-shop/lib/use-model-context'
import { loadModel } from '@/modules/product-3d-views-for-shop/lib/three/load-model'
import { preloadProductAssets } from '@/modules/product-3d-views-for-shop/lib/preload'
import { mountThumb } from '@/modules/product-3d-views-for-shop/lib/three/thumb-stage'
import { markModelFailed, markModelLoaded, useModelFailures } from '@/modules/product-3d-views-for-shop/lib/model-failures'
import { isWebglUnavailable, useWebglUnavailable } from '@/modules/product-3d-views-for-shop/lib/webgl-support'
// Loaded on demand, for the same reason the card overlay loads it on demand: a
// static import is a bundler edge, so Viewer3d's own 180 KB came down with the
// product page whether or not the shopper ever opened a model. The thumbnail
// strip's small previews are a separate, much lighter path (mountThumb) and are
// unaffected - what waits for a click is the full viewer.
const Viewer3d = dynamic(
  () => import('@/modules/product-3d-views-for-shop/components/public/Viewer3d').then((m) => m.Viewer3d),
  { ssr: false, loading: () => <div className="p3d-stage-loading"><span className="p3d-material-spinner" aria-hidden="true" /></div> },
)
import { ViewerChromeStyle } from '@/modules/product-3d-views-for-shop/components/public/P3dChrome'
import { fetchBundle } from '@/modules/product-3d-views-for-shop/lib/fabric-fetch'
import { useCustomColours, withCustomColours } from '@/modules/product-3d-views-for-shop/lib/custom-colours'
import { readGalleryPayload } from '@/modules/product-3d-views-for-shop/lib/pack/gallery-payload'
import type { P3dItem, P3dPayload, FabricBundle } from '@/modules/product-3d-views-for-shop/lib/types'
import type { P3dConfig } from '@/modules/product-3d-views-for-shop/lib/config'
import type { ShopGalleryExtraStageProps, ShopGalleryExtraThumbsProps } from '@/modules/shop/lib/gallery-media'

// The viewer + thumbnail chrome now lives in lib/viewer-css.ts, stamped through
// the shared ViewerChromeStyle (components/public/P3dChrome) and shared with the
// product-card 3D overlay so a stage looks identical wherever it is mounted, and
// a page that mounts both carries one copy between them. Colours are tokens
// throughout.

const Style = ViewerChromeStyle

// The file the stage actually draws for a strip item: the item's own, or - when the
// page has announced an add-on combination - that combination's file for the same
// product, if there is one. The stage uses this to pick what to build, and the strip
// uses it to know whether what it is offering will load: a thumbnail is only as good
// as the model the stage would put up for it.
function stageItemFor(all: P3dItem[], picked: P3dItem, signature: string): P3dItem {
  if (!signature) return picked
  return all.find((i) => i.productId === picked.productId && (i.context ?? '') === signature) ?? picked
}

// One auto-rotating thumbnail. The canvas is plain 2D and is painted by the
// shared renderer (lib/three/thumb-stage.ts) - see there for why every thumbnail
// on the page draws through a single WebGL context rather than one each.
function Thumb3d({ item, settings, fabric, active, unavailable = false, thumbClass, thumbOnClass, onPick }: {
  item: P3dItem
  settings: P3dConfig
  // Undefined while a painted item's slots are still being fetched (the thumbnail
  // mounts unpainted rather than waiting), null for an item nothing paints.
  fabric?: FabricBundle['slots'] | null
  active: boolean
  // The model this thumbnail opens would not load. It stays in the strip, marked,
  // so the shopper can see there is a 3D view and that it is not working right now,
  // rather than a thumbnail silently vanishing - but it cannot be picked.
  unavailable?: boolean
  thumbClass: string
  thumbOnClass: string
  onPick: () => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [failed, setFailed] = useState(false)

  // The slots as they were the moment this effect last ran, so a colour change
  // after the fetch lands is a dependency change here too - the thumbnail is
  // remounted, same as the stage rebuilds on an item.url change. A thumbnail is
  // cheap enough (64px, geometry already cached) that this costs nothing next to
  // the "the small picture doesn't match the big one" it fixes.
  const fabricSignature = JSON.stringify(fabric ?? [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let teardown: (() => void) | null = null
    let cancelled = false

    // Backing store in device pixels; the CSS box is what sizes it on screen.
    // Left at a fixed 64 rather than measured: shop's thumbnails are 64px, this
    // never needs to be sharper than the box it is blitted into, and measuring
    // would mean a layout read per thumbnail on every mount.
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(64 * dpr)
    canvas.height = Math.round(64 * dpr)

    loadModel(item.url, item.format)
      .then(async (model) => {
        // Said even when this thumbnail has since gone: the file loading is a fact
        // about the file, and the strip wants to know it (lib/model-failures.ts).
        markModelLoaded(item.url)
        if (cancelled) return
        teardown = await mountThumb(canvas, model, settings, fabric ?? [])
        if (!teardown) setFailed(true)
        // Mounted after the await resolved but cancelled meanwhile: tear it
        // straight back down, or a model outlives the thumbnail that asked for it.
        if (cancelled) { teardown?.(); teardown = null }
      })
      .catch(() => {
        markModelFailed(item.url)
        if (!cancelled) setFailed(true)
      })

    return () => { cancelled = true; teardown?.() }
    // settings is page-static (server-resolved, never changes without a reload
    // that remounts this), so it is read at mount rather than watched - watching a
    // fresh object each render would rebuild every thumbnail on the page on every
    // parent render. fabric is read through fabricSignature instead of itself: a
    // fresh array/object each render must not remount the thumbnail, only an
    // actual change of colour should.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.url, item.format, fabricSignature])

  return (
    <button
      type="button"
      onClick={unavailable ? undefined : onPick}
      // Truly disabled rather than aria-disabled: there is nothing behind it to
      // reach, so it has no business taking a tab stop either.
      disabled={unavailable}
      className={`${active && !unavailable ? thumbOnClass : thumbClass} p3d-thumb${unavailable ? ' p3d-thumb-off' : ''}`}
      aria-label={unavailable ? `The ${item.label} of this product is unavailable` : `Show the ${item.label} of this product`}
      aria-pressed={active && !unavailable}
    >
      <canvas ref={canvasRef} className="p3d-thumb-canvas" aria-hidden="true" />
      {/* The pill is what tells a shopper this thumbnail is not another photo.
          It stays put when only the small preview could not be drawn - the model
          itself may still load on the stage. A model that will not load at all
          is the `unavailable` case below, which covers the thumbnail outright. */}
      <span className="p3d-pill">3D</span>
      {unavailable && <span className="p3d-thumb-off-label" aria-hidden="true">Unavailable</span>}
      {failed && !unavailable && <span className="sr-only">3D preview unavailable</span>}
    </button>
  )
}

// `previewProductIds` is spelled out alongside shop's contract deliberately: the
// build gate composes this module against the shop version core currently pins,
// which may predate the field. Same optional prop, not a second one.
export function Gallery3dThumbs({ payload, activeProductId, featuredProductIds = [], previewProductIds = [], activeKey, onPick, thumbClass, thumbOnClass }: ShopGalleryExtraThumbsProps & { previewProductIds?: string[] }) {
  // Packed on the wire (lib/pack/gallery-payload.ts) and unpacked here, at the
  // boundary, so everything below reads the plain P3dPayload it always has.
  const raw = readGalleryPayload(payload)
  // The strip offers BASE models only. Add-on-combination files (a tagged
  // context) exist for the stage to swap to when the page announces that
  // combination - a thumbnail each would fill the strip with near-identical
  // desks the shopper never asked to compare. This also keeps the idle preload
  // below to the files a plain visit can actually show.
  const data: P3dPayload = { ...raw, items: raw.items.filter((i) => !(i.context ?? '')) }

  // Hold the last variation the shopper fully settled on. Mid-change - they've
  // switched one option and not yet repicked the others - shop hands us a null
  // activeProductId, since no whole combination resolves. Left to itself that
  // pulls the chosen variation's model straight off the strip and hands the stage
  // back to a photo, so a shopper reconfiguring watches the 3D view they were
  // studying blink out on every partial step. Keep showing the last resolved
  // variation's model through that gap; we only trade the remembered id for a new
  // one once a full variation resolves again (activeProductId goes non-null).
  const [lastResolved, setLastResolved] = useState<string | null>(activeProductId)
  if (activeProductId !== null && activeProductId !== lastResolved) setLastResolved(activeProductId)
  // Part-way through the options, the first variation still matching the picks
  // that has a model of its own (see previewModelProductId). It beats the
  // remembered one: the shopper has just picked something that variation may no
  // longer match, and this is the model of what they DID pick. Null when nothing
  // matching has a model, which leaves the remembered one standing as before.
  const previewProductId = activeProductId === null ? previewModelProductId(data, previewProductIds) : null
  const effectiveProductId = activeProductId ?? previewProductId ?? lastResolved

  // The promoted variations, which the host keeps up until a whole combination
  // resolves - so a part-made choice leaves the opening view exactly as it is
  // rather than swapping the model the shopper is studying for another one.
  // `effectiveProductId` is passed rather than `activeProductId` so a
  // mid-reconfigure gap keeps showing the model they had settled on.
  const items = visibleItems(data, effectiveProductId, featuredProductIds)

  // Which files have refused to load, and the add-on combination in force, so each
  // thumbnail can be judged by the file the stage would actually draw for it.
  const isFailed = useModelFailures()
  const { signature } = useModelContext(raw.parentProductId)
  // A browser that cannot draw ANY model (see lib/webgl-support.ts) gets no 3D
  // thumbnails at all and a stage that stays on the photographs: an ordinary photo
  // gallery, rather than a row of 3D offers that each go grey on contact.
  const noWebgl = useWebglUnavailable()
  const unavailable = (item: P3dItem): boolean => noWebgl || isFailed(stageItemFor(raw.items, item, signature).url)

  // Who the stage belongs to - us, or the shopper who has clicked a photograph.
  // The rule lives in lib/stage-hold.ts; all this holds is where it has got to.
  // Every pick the module makes goes through `ask` so the hold sees it, and the
  // effect below feeds it what the host ended up showing.
  const hold = useRef<StageHold>(freshHold)
  // Set when the module handed the stage back because its model would not load;
  // see the failure effect below.
  const fellBack = useRef(false)
  const ask = useCallback((key: string | null) => {
    hold.current = asked(hold.current, key)
    onPick(key)
  }, [onPick])

  // Fed as it happens rather than worked out at the moment it is needed: the hold
  // is watching the stage change hands, and by the time a variation change asks
  // the question the handover it turned on is several renders back.
  useEffect(() => {
    hold.current = showing(hold.current, activeKey)
    if (activeKey !== null) fellBack.current = false
  }, [activeKey])

  // The model on the stage would not load. Hand the stage back to the product's
  // photograph rather than leaving a shopper staring at an apology, and remember
  // we did, so the next variation change can bring the 3D view back - but only
  // once its model has actually loaded (see the lead effect below). Asked through
  // `ask` like every other handover of ours, so the hold reads it as the module's
  // doing and not as the shopper turning their back on the model.
  const activeItem = activeKey === null ? undefined : items.find((i) => i.key === activeKey)
  const activeFailed = activeItem ? unavailable(activeItem) : false
  useEffect(() => {
    if (!activeFailed) return
    fellBack.current = true
    ask(null)
  }, [activeFailed, ask])

  // The shopper had a model on the stage and then changed variation to one that
  // does not offer it. Hand the stage back rather than leaving it showing a model
  // the strip no longer lists - the contract requires this, and it is the case
  // that produces "why am I looking at the oak one, I picked walnut".
  const stale = activeKey !== null && !items.some((i) => i.key === activeKey)
  useEffect(() => {
    if (stale) ask(null)
  }, [stale, ask])

  // Lead the stage with the model instead of waiting for a click: a product that
  // carries a 3D view opens on the thing the shopper can spin, not on a flat photo
  // they then have to hunt past. Fires once, on first paint, and only when a model
  // is actually on offer for the opening view - a later variation change is handled
  // by the effect below instead.
  const ledWithModel = useRef(false)
  useEffect(() => {
    if (ledWithModel.current) return
    ledWithModel.current = true
    const first = items[0]
    // isWebglUnavailable() asked directly, not through `noWebgl`: this runs on the
    // hydration pass, whose snapshot is the server's optimistic "3D works".
    if (activeKey === null && first && !unavailable(first) && !isWebglUnavailable()) ask(first.key)
    // Read once on mount - the opening view is a one-shot decision, so items,
    // activeKey and ask are deliberately not dependencies here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Once the shopper has settled on a full variation that carries its own 3D model,
  // lead the stage with that model - it is the exact thing they configured, painted
  // live below, so it should be what they are looking at rather than the product's
  // generic view. Fires on each variation change, not every render.
  //
  // Unless the shopper has put a photograph on the stage themselves, in which case
  // the stage is theirs and stays theirs: they change a finish and get that finish's
  // first picture, not the model dragged back over the top of it. Clicking a
  // photograph is how a shopper says "I want to look at the pictures", and answering
  // every subsequent option change by grabbing the stage back is the module arguing
  // with them. The 3D thumbnail is still right there when they want it again.
  //
  // The part-made stand-in leads the same way, so picking a finish swings the
  // stage round to that finish's model without waiting on the last option.
  //
  // After a model failed and the stage fell back to a photograph, the new model is
  // loaded FIRST and the stage only swings back to 3D once it has - so a second
  // broken file leaves the shopper on the photograph they are already looking at,
  // rather than flashing a loading stage and an apology over it. A file already
  // known to be broken is not tried at all.
  const leadProductId = activeProductId ?? previewProductId
  useEffect(() => {
    if (leadProductId === null) return
    if (!mayLead(hold.current)) return
    const own = items.find((i) => i.productId === leadProductId)
    if (!own || activeKey === own.key || unavailable(own) || isWebglUnavailable()) return
    if (!fellBack.current) { ask(own.key); return }
    const target = stageItemFor(raw.items, own, signature)
    let cancelled = false
    loadModel(target.url, target.format)
      .then(() => {
        // The clone is not wanted - this was only ever "does it load" - and is left
        // for the garbage collector: it was never drawn, so it holds nothing on the
        // GPU, and disposing it would free geometry the cached master shares.
        markModelLoaded(target.url)
        if (!cancelled && mayLead(hold.current)) ask(own.key)
      })
      .catch(() => markModelFailed(target.url))
    return () => { cancelled = true }
    // Keyed on the variation to lead with alone; items/activeKey/ask are read as
    // the source, not triggers, and watching them would re-lead on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadProductId])

  // Whether the shopper has shown any interest in the 3D view yet - hovering or
  // focusing a thumbnail, or actually opening one. Until they have, the caches stay
  // cold on purpose. See the effect below.
  const [wantsPreload, setWantsPreload] = useState(false)
  const interested = wantsPreload || activeKey !== null

  // Warm the model and swatch caches in the background, so a later variation change
  // paints from memory instead of fetching. Scheduled on idle so it trails first
  // paint rather than competing with it, and aborted on unmount so a shopper who
  // leaves does not leave a preload running. A real pick that lands mid preload is
  // not fought: it shares the same cached promise (see load-model.ts).
  //
  // WAITS FOR INTEREST, and that is the whole point of the gate. This strip mounts on
  // every product page carrying a model, but the textures it warms are the fabric
  // photographs the viewer paints with - full-size, because a shrunk texture blurs
  // into mush on a model at true scale. Measured on a live product page, that was
  // **five megabytes** of swatch originals fetched by every single visitor, for a
  // viewer most of them never open. Hovering a thumbnail, focusing one with the
  // keyboard, or opening the view starts it - all of which happen a comfortable
  // moment before the first colour change, which is what the warming is for.
  useEffect(() => {
    if (!interested) return
    const controller = new AbortController()
    type IdleWindow = Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (handle: number) => void
    }
    const w = window as IdleWindow
    let idle: number | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const start = (): void => { void preloadProductAssets(data, controller.signal) }
    // requestIdleCallback where the browser has it (it waits for a genuine lull); a
    // short timeout everywhere else (Safari has no rIC), so the preload always trails
    // first paint rather than landing in the middle of it.
    if (typeof w.requestIdleCallback === 'function') {
      idle = w.requestIdleCallback(start, { timeout: 3000 })
    } else {
      timer = setTimeout(start, 1200)
    }
    return () => {
      controller.abort()
      if (idle !== null) w.cancelIdleCallback?.(idle)
      if (timer !== null) clearTimeout(timer)
    }
    // Runs once, on the first sign of interest. `data` is the server-resolved,
    // page-static payload - it does not change without a navigation that remounts
    // this - so it is read here rather than watched, matching how the thumbnails and
    // viewer treat settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interested])

  if (items.length === 0 || noWebgl) return null

  // Same rule the stage uses to decide painted vs plain (see Gallery3dStage): every
  // model on a product configured for fabric is live-coloured - and that has to
  // include the thumbnails, or the small picture in the strip shows the file's
  // original colours while the big view the shopper is looking at shows the ones
  // they actually chose.
  const painted = Boolean(data.fabric)

  // Pointer or keyboard on the strip is enough - the shopper is looking at the 3D
  // thumbnails, which is as early a warning as there is. `once` semantics come from
  // the state itself: setting it true a second time changes nothing.
  const noticeInterest = () => setWantsPreload(true)

  return (
    <>
      <Style />
      <span
        aria-hidden="true"
        style={{ display: 'contents' }}
        onPointerEnter={noticeInterest}
        onFocusCapture={noticeInterest}
      >
      {items.map((item) =>
        painted ? (
          <PaintedThumb3d
            key={item.key}
            payload={data}
            item={item}
            active={item.key === activeKey}
            unavailable={unavailable(item)}
            thumbClass={thumbClass}
            thumbOnClass={thumbOnClass}
            onPick={() => ask(item.key)}
          />
        ) : (
          <Thumb3d
            key={item.key}
            item={item}
            settings={data.settings}
            active={item.key === activeKey}
            unavailable={unavailable(item)}
            thumbClass={thumbClass}
            thumbOnClass={thumbOnClass}
            onPick={() => ask(item.key)}
          />
        ),
      )}
      </span>
    </>
  )
}

// Resolved fabric bundles held by parent|child, so flicking back to a colour already
// seen paints from memory rather than re-resolving it server-side. Module-scoped and
// keyed by the pair the resolver itself keys on; a page's worth of colours is a bounded
// set, and the data is per-variation catalogue data that does not change under the
// shopper. Holds the PROMISE, so two picks of the same child in quick succession share
// one request rather than racing - the same bargain the model and texture caches make.
// Thumbnail counterpart to PaintedStage: fetches the same cached bundle (the
// shared fetchBundle cache below means this is a memory hit whenever the stage
// has already resolved this variation, which is the common case - the shopper
// picked the option, the stage fetched, and the thumbnail asks a beat later)
// and hands the slots to Thumb3d. Slots start null and the thumbnail mounts
// unpainted until they land, same as the stage does.
function PaintedThumb3d({ payload, item, active, unavailable, thumbClass, thumbOnClass, onPick }: {
  payload: P3dPayload
  item: P3dItem
  active: boolean
  unavailable: boolean
  thumbClass: string
  thumbOnClass: string
  onPick: () => void
}) {
  const [bundle, setBundle] = useState<{ slots: FabricBundle['slots']; custom: FabricBundle['customColourSlots'] } | null>(null)
  // A colour typed in on the page (a custom RAL code) paints its part here too, so
  // the thumbnail matches the stage.
  const customColours = useCustomColours(payload.parentProductId)

  useEffect(() => {
    let cancelled = false
    fetchBundle(payload.parentProductId, item.productId)
      .then((b) => { if (!cancelled) setBundle({ slots: b?.slots ?? [], custom: b?.customColourSlots }) })
      .catch(() => { if (!cancelled) setBundle({ slots: [], custom: undefined }) })
    return () => { cancelled = true }
  }, [payload.parentProductId, item.productId])

  const slots = useMemo(() => (bundle ? withCustomColours(bundle.slots, bundle.custom, customColours) : null), [bundle, customColours])

  return (
    <Thumb3d
      item={item}
      settings={payload.settings}
      fabric={slots}
      active={active}
      unavailable={unavailable}
      thumbClass={thumbClass}
      thumbOnClass={thumbOnClass}
      onPick={onPick}
    />
  )
}

// The stage for a variation's own model: the picked file, re-textured live from the
// shopper's choices. It fetches the resolved fabric slots for the variation the model
// hangs off and hands Viewer3d the paints; a colour change repaints in place, handled
// inside Viewer3d.
//
// This component is NOT remounted on a variation change (see the call site) - it
// persists, so the WebGL context and the model on it survive a colour pick and only
// the painted texture changes. That is what makes a colour change cheap.
function PaintedStage({ payload, item, context, extraValueIds }: {
  payload: P3dPayload
  item: P3dItem
  // The add-on combination in force: picks the context-tagged file server-side
  // and carries the companion values that paint its extra parts. Both default
  // to none, which is exactly the original request.
  context?: string
  extraValueIds?: string[]
}) {
  // The resolved slots, or null before the first fetch lands - rendered unpainted until
  // then. On a LATER colour change the previous colours deliberately stay on screen
  // while the new bundle is in flight: the model is already correct and only its fabric
  // is about to change, so holding the old texture for that moment reads as the colour
  // updating, where blanking to unpainted would read as the model breaking and coming
  // back.
  // The landed slots, TAGGED with the variation they resolved for. The tag is what
  // says whether the current variation's bundle is still in flight - `pending` below
  // is derived from it on render rather than juggled as a second piece of state, so
  // the two can never disagree. While pending, the PREVIOUS variation's slots keep
  // painting the model (holding the old colour reads as the colour updating, where
  // blanking would read as the model breaking), and the viewer shows its
  // material-loading skeleton over the top via fabricPending - the shopper's wait
  // starts at the colour click, not at the moment the resolved slots begin painting,
  // and without this the first (server) half of that wait showed nothing at all. A
  // cached bundle resolves on the spot, and the overlay's own appearance delay keeps
  // that instant round-trip invisible.
  // Tagged with the variation AND the add-on combination it resolved for, so a
  // context or companion-colour change re-fetches exactly like a colour pick.
  const extraKey = (extraValueIds ?? []).join(',')
  const fetchTag = `${item.productId}|${context ?? ''}|${extraKey}`
  const [resolved, setResolved] = useState<{
    tag: string
    slots: FabricBundle['slots']
    custom: FabricBundle['customColourSlots']
    realCm: number | null
    scaleAxis: 'height' | 'width'
  } | null>(null)
  // Colours the shopper types in on the page (a custom RAL code): painted onto the
  // parts the resolver could only name - see lib/custom-colours.ts. A new code
  // repaints in place, like any colour pick, with no fetch at all.
  const customColours = useCustomColours(payload.parentProductId)

  useEffect(() => {
    let cancelled = false
    fetchBundle(payload.parentProductId, item.productId, { context, extraValueIds })
      .then((bundle) => {
        // A variation the resolver could not place (missing config, absent companion
        // tables) resolves to no paints, and the model stays on the stage unpainted
        // rather than vanishing.
        if (!cancelled) setResolved({
          tag: fetchTag,
          slots: bundle?.slots ?? [],
          custom: bundle?.customColourSlots,
          realCm: bundle?.realCm ?? null,
          scaleAxis: bundle?.scaleAxis ?? 'height',
        })
      })
      .catch(() => { if (!cancelled) setResolved({ tag: fetchTag, slots: [], custom: undefined, realCm: null, scaleAxis: 'height' }) })
    return () => { cancelled = true }
    // payload.parentProductId is page-static; the variation whose model this is,
    // the context and the companion values drive the fetch, and a cached bundle
    // resolves on the spot. extraValueIds is watched through its joined string
    // so a fresh-but-equal array does not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload.parentProductId, fetchTag])

  const pending = resolved?.tag !== fetchTag
  const paintedSlots = useMemo(() => withCustomColours(resolved?.slots ?? [], resolved?.custom, customColours), [resolved, customColours])
  return (
    <Viewer3d
      item={item}
      settings={payload.settings}
      fabric={{ slots: paintedSlots, realCm: resolved?.realCm ?? null, scaleAxis: resolved?.scaleAxis ?? 'height' }}
      fabricPending={pending}
    />
  )
}

export function Gallery3dStage({ payload, itemKey }: ShopGalleryExtraStageProps) {
  // Unpacked at the boundary, like the strip's - the same object comes back for the
  // same payload, so the stage and the strip share one unpack between them.
  const data = readGalleryPayload(payload)

  // The add-on combination the page has announced (empty until an accessories
  // box - or whatever else speaks the contract - says otherwise). Subscribed
  // unconditionally: hooks may not sit behind the early return below.
  const { signature, extraValueIds } = useModelContext(data.parentProductId)

  // Looked up across every item rather than the visible ones: the strip decides
  // what may be picked, and re-deciding it here would only add a second opinion
  // about which model is on the stage.
  const picked = data.items.find((i) => i.key === itemKey) ?? null
  if (!picked) return null

  // Exact-or-base: the picked product's file for the active combination when
  // one exists, else the picked (base) file untouched. The strip only ever
  // offers base items, so `picked.context` is '' here and the swap is always
  // base -> tagged, never sideways.
  const item = stageItemFor(data.items, picked, signature)

  // Every model on a product configured for fabric is painted live, the product's
  // own generic view included. A model on a product with no fabric config shows as
  // a plain 3D view.
  //
  // The product's own model used to be excluded, on the reasoning that there is
  // nothing to paint it with until the shopper has settled on a whole combination.
  // That was only ever half true, and stopped being true at all once the resolver
  // learned to read PRODUCT-LEVEL attribute values: a finish that is the same across
  // the whole range - a leg colour, a powder-coated frame - is known before a single
  // option is picked, so leaving the opening view unpainted showed the raw file
  // colours and then snapped to the real finish the moment a variation resolved. The
  // parts that genuinely do depend on the shopper's choices simply resolve to nothing
  // for this model and stay as the file has them, which is what they always did.
  const painted = Boolean(data.fabric)
  return (
    <>
      <Style />
      {painted
        // Deliberately NOT keyed by item.productId. A colour change is a different
        // variant child, so keying on it remounted this whole subtree on every colour
        // pick - tearing down the WebGL context and rebuilding it (new renderer, a
        // freshly generated PMREM environment, the model re-cloned and re-uploaded to
        // the GPU, re-framed, shadow catcher rebuilt) for what is only a change of
        // texture on one material. That rebuild, not the texture fetch, was the bulk
        // of the seconds a shopper waited on each option change, and it made Viewer3d's
        // whole repaint-in-place path unreachable for the exact case it was written
        // for. Unkeyed, the viewer persists: Viewer3d rebuilds only when item.url
        // genuinely changes (a headrest-style model swap - or a context swapping the
        // base file for a combined one), and a plain colour change repaints in place.
        ? <PaintedStage payload={data} item={item} context={signature} extraValueIds={extraValueIds} />
        : <Viewer3d item={item} settings={data.settings} />}
    </>
  )
}
