'use client'

import type { BufferGeometry, DirectionalLight, Material, Matrix4, Object3D, Scene, Texture, WebGLRenderer } from 'three'
import { isWebglUnavailable, markWebglUnavailable } from '@/modules/product-3d-views-for-shop/lib/webgl-support'
import type { P3dFormat } from '@/modules/product-3d-views-for-shop/lib/formats'
import type { P3dConfig } from '@/modules/product-3d-views-for-shop/lib/config'

// The lighting numbers addLights needs, pulled out of the full config so this
// file - shared by the stage viewer and the thumbnail strip - depends on the
// four intensities it actually uses rather than the whole settings shape. Every
// default is the value this module hardcoded before the settings existed, so a
// caller that passes nothing lights a scene exactly as it always did.
export type P3dLighting = Pick<
  P3dConfig,
  'environmentIntensity' | 'ambientIntensity' | 'keyLightIntensity' | 'fillLightIntensity'
>

const DEFAULT_LIGHTING: P3dLighting = {
  environmentIntensity: 1,
  ambientIntensity: 0.6,
  keyLightIntensity: 1.2,
  fillLightIntensity: 0.4,
}

// Loading and framing a model, kept apart from the React components so both the
// thumbnails and the stage viewer frame a model identically - a thumbnail that
// sat at a different distance from its own stage would read as a different model.
//
// Everything here imports three dynamically. three plus a loader is the better
// part of a megabyte, and a shop's product page must not carry that for the sake
// of the products that have no model - which is nearly all of them. These
// functions are only ever called from inside an effect, on a page that has
// already established it has a model to draw, so the cost lands on the shoppers
// who actually get something for it.

// Loaded once and shared: two thumbnails of the same file should not fetch and
// parse it twice, and a size run pointing every variation at one model is the
// normal case, not the exotic one. Keyed by url, holding the promise rather than
// the result so concurrent callers share one parse rather than racing.
const cache = new Map<string, Promise<Object3D>>()

// Where app/api/decoders/[file]/route.ts serves this module's copies of the Draco
// decoder and the Basis Universal transcoder. Same-origin and relative, so it follows
// the site wherever it is deployed and needs no env var; see assets/draco/README.md and
// assets/basis/README.md for why these are fetched files rather than imports.
//
// One directory for both because their filenames do not collide and each loader asks
// only for its own.
const DECODER_PATH = '/api/m/product-3d-views-for-shop/decoders/'

// One DRACOLoader for the page, built on first use and never disposed.
//
// It is worth sharing rather than making per parse: each instance keeps its own pool of
// Web Workers, each with its own compiled copy of the wasm decoder, so a product whose
// variations are all Draco files would otherwise stand up a fresh pool per model and
// leave the old ones running. three's own guidance is the same - "create one DRACOLoader
// instance and reuse it".
//
// Held as the PROMISE, matching the caches above, so two models parsing at once share
// one decoder rather than racing to build two.
type DracoLoader = InstanceType<
  typeof import('three/examples/jsm/loaders/DRACOLoader.js')['DRACOLoader']
>
let dracoLoader: Promise<DracoLoader> | null = null

async function getDracoLoader(): Promise<DracoLoader> {
  if (!dracoLoader) {
    dracoLoader = (async () => {
      const { DRACOLoader } = await import('three/examples/jsm/loaders/DRACOLoader.js')
      return new DRACOLoader().setDecoderPath(DECODER_PATH)
    })()
  }
  return dracoLoader
}

// One KTX2Loader for the page, on exactly the same terms as the DRACOLoader above: its
// own Web Worker pool, its own compiled transcoder, shared rather than rebuilt per parse.
type Ktx2Loader = InstanceType<
  typeof import('three/examples/jsm/loaders/KTX2Loader.js')['KTX2Loader']
>
let ktx2Loader: Promise<Ktx2Loader> | null = null

/**
 * Build the KTX2 transcoder now, using this renderer for its capability check.
 *
 * Called by each viewer as it builds its renderer, and fire-and-forget: nothing waits on
 * it and a failure is already swallowed by tryKtx2Loader.
 *
 * The point is to spend a renderer that already exists rather than one of our own. A
 * WebGL context is a scarce per-page resource - browsers cap them at around sixteen and
 * silently drop the OLDEST when a new one takes it over the line - so on a product page
 * already holding a stage viewer and a thumbnail strip, opening another just to ask the
 * GPU a question is how the strip ends up recovering from a context loss it never needed
 * to have.
 *
 * Doing the work HERE rather than holding the renderer for later is the whole design.
 * A viewer's renderer is disposed when it unmounts, and a stored reference would leave
 * this file asking a dead context about its capabilities - or answering from one. The
 * check is synchronous and runs while the renderer is demonstrably alive, and nothing is
 * kept afterwards.
 */
export function warmKtx2Support(renderer: WebGLRenderer): void {
  void tryKtx2Loader(renderer)
}

/**
 * The KTX2 texture transcoder, built once per page.
 *
 * KHR_texture_basisu is the third compression a glTF can arrive under, and the only one
 * of the three that compresses TEXTURES rather than geometry. Like Draco and meshopt
 * before it, GLTFLoader refuses a file using it outright when no transcoder is
 * registered ("THREE.GLTFLoader: setKTX2Loader must be called before loading KTX2
 * textures"), which reaches the admin as a model that simply never appeared - the exact
 * failure the other two decoders were wired up to stop.
 *
 * It is worth having even though nothing in Cactus writes KTX2 today: gltfpack, Blender's
 * newer exporters and gltf-transform all produce it, so a site owner who optimises a
 * model with their own tools before uploading it should get a model that works rather
 * than a blank stage. And a KTX2 texture stays compressed ON THE GPU, which is a
 * different saving from a smaller download: a 2048px map costs about 16 MB of video
 * memory as PNG or JPEG whatever its file size, and a fraction of that as KTX2. On a
 * phone that is the difference between a product page that renders and one that runs the
 * tab out of memory.
 *
 * detectSupport needs a renderer only to ask the GPU which compressed formats it can
 * take (ASTC, ETC, BC, and so on), so the transcoder knows what to transcode TO. A
 * viewer passes its own (see warmKtx2Support); a caller with none - the background
 * preload runs at idle, with no viewer necessarily mounted - gets a renderer built
 * purely to ask, and disposed immediately. Every renderer on a page is on the same GPU,
 * so the answer does not vary and is asked once.
 */
async function getKtx2Loader(probe?: WebGLRenderer): Promise<Ktx2Loader> {
  if (!ktx2Loader) {
    ktx2Loader = (async () => {
      const { KTX2Loader } = await import('three/examples/jsm/loaders/KTX2Loader.js')
      const { WebGLRenderer } = await import('three')
      const loader = new KTX2Loader().setTranscoderPath(DECODER_PATH)

      // Alive for one synchronous question, and only when the caller had none to lend.
      //
      // A machine whose browser cannot make a WebGL context at all (a blocklisted
      // driver, hardware acceleration off, a browser release whose graphics backend
      // refuses the GPU) throws here. That answer does not change for the life of the
      // page, so it is remembered: without that, every glTF the background preload
      // parses asked again, and each refusal printed its own pair of WebGL errors to
      // the console - a page of them for one product with a dozen variants. A viewer
      // lending its own renderer is still allowed through, since if that renderer
      // exists the machine evidently can make one after all.
      if (!probe && isWebglUnavailable()) throw new Error('WebGL is unavailable on this device')
      let own: WebGLRenderer | null = null
      if (!probe) {
        try {
          own = new WebGLRenderer()
        } catch (error) {
          markWebglUnavailable()
          throw error
        }
      }
      try {
        loader.detectSupport(probe ?? own!)
      } finally {
        // Only ours to retire. Retiring a viewer's renderer here would take its
        // canvas down with it. disposeRenderer, not plain dispose(): dispose() keeps
        // the WebGL context alive until the collector gets round to the orphaned
        // canvas, and a context leaked on every page load counts against the
        // browser's live-context cap like any other.
        if (own) disposeRenderer(own)
      }
      return loader
    })()
  }
  return ktx2Loader
}

/**
 * The KTX2 transcoder, or null if one could not be built.
 *
 * Registering the transcoder must never be the thing that stops a model loading. Every
 * step in getKtx2Loader can fail on a machine with no working WebGL at all - a locked
 * down browser, a blocklisted driver, a headless environment - and an ordinary GLB, which
 * is nearly all of them, has no KTX2 texture in it and does not care. Letting that
 * failure through would turn "this device cannot do compressed textures" into "this
 * device cannot open any 3D model", which is a far larger claim than the facts support.
 *
 * A file that genuinely does carry KTX2 textures still fails on such a device, with
 * GLTFLoader's own message about the missing loader. That is the honest outcome: there is
 * no rendering it there either way.
 */
async function tryKtx2Loader(probe?: WebGLRenderer): Promise<Ktx2Loader | null> {
  try {
    return await getKtx2Loader(probe)
  } catch (error) {
    console.warn('[product-3d-views] KTX2 textures are unavailable on this device:', error)
    // Cleared so a later load can try again: the usual cause of a failed renderer is a
    // context budget that was momentarily full, which is a passing condition.
    ktx2Loader = null
    return null
  }
}

async function parse(url: string, format: P3dFormat): Promise<Object3D> {
  const model = await parseRaw(url, format)
  await normaliseMaterials(model, format)
  return model
}

/**
 * Fetch a model's bytes.
 *
 * Kicked off by parseRaw BEFORE it awaits its loader imports, which is the whole reason
 * this is separate. The loaders' own `loadAsync(url)` does the two in series: the dynamic
 * import of the loader chunk (and, for glTF, the meshopt decoder beside it) has to
 * resolve before a single byte of the model is asked for. Those are independent waits -
 * one is a script on our own origin, the other is a large file from the media Worker -
 * and running them one after the other adds the whole of the first to the time before a
 * shopper sees anything.
 *
 * Overlapping them costs nothing and is worth the most on exactly the connection that
 * can least afford it: on a slow mobile link the loader chunk's round trip is dead time
 * that the model download now fills.
 *
 * Deliberately a plain fetch rather than three's FileLoader, so nothing lands in three's
 * own cache. This module keeps its own cache of PARSED models (see loadModel), which is
 * the expensive half; a second copy of the raw bytes would be megabytes held for nothing.
 */
async function fetchModelBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url)
  if (!response.ok) {
    // Worth stating in full: a model url carries a signed token (see
    // lib/media/asset-token.ts), so the interesting failure here is a 403 from an
    // expired one, which is otherwise indistinguishable from a broken file.
    throw new Error(`Could not fetch model (${response.status} ${response.statusText})`)
  }
  return response.arrayBuffer()
}

async function parseRaw(url: string, format: P3dFormat): Promise<Object3D> {
  // Started first, awaited last. See fetchModelBytes.
  const bytes = fetchModelBytes(url)
  // What a loader needs to resolve a file's relative references against - the directory
  // the file itself sits in. loadAsync() derives this from the url on the caller's
  // behalf; parse() has to be told, and a loader told nothing resolves against the page
  // instead, which for a .gltf pointing at a sibling .bin is the difference between a
  // model and a blank stage.
  const { LoaderUtils } = await import('three')
  const resourcePath = LoaderUtils.extractUrlBase(url)

  switch (format) {
    case 'glb':
    case 'gltf': {
      const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js')
      const loader = new GLTFLoader()
      // EXT_meshopt_compression: a glTF extension a lot of export pipelines now turn
      // on by default (gltfpack, and Blender's "Compression" tick), and one the loader
      // refuses outright without a decoder - "setMeshoptDecoder must be called before
      // loading compressed files", which reads to the admin as a broken upload rather
      // than as a missing decoder. The decoder is three's own, bundled with it and
      // carrying its wasm inline, so this fetches nothing extra at runtime and there
      // is no decoder path to keep in step.
      //
      // Imported and awaited inside this branch rather than at module scope: it is
      // ~24kB that only glTF needs, and only the compressed ones at that - but it must
      // be ready BEFORE the parse, since the loader asks the decoder synchronously
      // once it meets the extension.
      const { MeshoptDecoder } = await import('three/examples/jsm/libs/meshopt_decoder.module.js')
      await MeshoptDecoder.ready
      loader.setMeshoptDecoder(MeshoptDecoder)
      // KHR_draco_mesh_compression: the OTHER compression a glTF can arrive under, and
      // by some distance the more common of the two - it is what Blender's exporter
      // means by "Compression", what gltf-pipeline writes by default, and what most
      // "optimise my GLB" tools produce. Like meshopt, GLTFLoader refuses a file using
      // it outright when no decoder is registered ("No DRACOLoader instance provided"),
      // which reached the admin as a model that simply never appeared.
      //
      // Unlike meshopt, the decoder is not bundled with three as a module - it is an
      // Emscripten build this module ships in assets/draco and serves from its own
      // route. Registered unconditionally because it costs nothing until a file
      // actually uses the extension: DRACOLoader fetches its wasm lazily, on the first
      // compressed primitive it meets, so an uncompressed GLB never asks for it.
      loader.setDRACOLoader(await getDracoLoader())
      // KHR_texture_basisu: compressed textures. Registered unconditionally for the same
      // reason as Draco - it costs nothing until a file actually carries one, since
      // KTX2Loader fetches its transcoder lazily on the first compressed texture it
      // meets, so an ordinary GLB never asks for it. See getKtx2Loader.
      const ktx2 = await tryKtx2Loader()
      if (ktx2) loader.setKTX2Loader(ktx2)
      // parse(), not loadAsync(): the bytes were already on their way before any of the
      // above was imported. The path argument is what loadAsync would have worked out
      // for itself.
      const gltf = await loader.parseAsync(await bytes, resourcePath)
      // GLTFLoader hands the clips back BESIDE the scene, not on it, so returning
      // gltf.scene alone drops them and an animated file plays as a still. Parking
      // them on the scene's own `animations` is what makes them survive the clone
      // in loadModel: Object3D.copy() copies that array by reference, and the clips
      // bind to nodes by NAME, which cloning preserves. Anything else - userData,
      // a side map keyed by the master - either gets JSON-mangled by copy() or goes
      // stale the moment the cache hands out a second instance.
      gltf.scene.animations = gltf.animations
      return gltf.scene
    }
    case 'obj': {
      const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js')
      // No .mtl is fetched: the admin uploaded one file, and an OBJ's materials
      // live in a sibling that was never uploaded with it. What the file DOES
      // carry is its `usemtl` names, which the loader keeps on the materials it
      // invents - so the fabric configurator's slots still work on an OBJ even
      // though nothing describes what those slots should look like.
      //
      // An OBJ is text rather than binary, so the one decode the other formats do not
      // need. UTF-8 because that is what OBJLoader's own FileLoader would have used.
      return new OBJLoader().parse(new TextDecoder().decode(await bytes))
    }
    case 'fbx': {
      const { FBXLoader } = await import('three/examples/jsm/loaders/FBXLoader.js')
      // FBXLoader reads both the binary and the ASCII flavour from the same buffer, so
      // this needs no branch of its own.
      return new FBXLoader().parse(await bytes, resourcePath)
    }
    case '3ds': {
      const { TDSLoader } = await import('three/examples/jsm/loaders/TDSLoader.js')
      return new TDSLoader().parse(await bytes, resourcePath)
    }
  }
}

// The colour and roughness an OBJ's materials are given. An OBJ arrives here with
// no material information at all (see parseRaw), so these are OUR choice, not the
// file's: a light neutral grey with a soft sheen, the "unpainted model" look, and
// deliberately off pure white. Pure white is the one albedo that cannot help but
// clip - it reflects every photon the rig sends it - so an OBJ left at the
// loader's default was permanently at the top of the exposure range while every
// glTF beside it sat in the middle. Roughness is mid-matte rather than glossy,
// because a specular hotspot on a shape with no texture reads as a rendering
// fault rather than a finish.
const UNDESCRIBED_COLOUR = 0xcccccc
const UNDESCRIBED_ROUGHNESS = 0.6

/**
 * Put every material in a model onto the same lighting model: MeshStandardMaterial.
 *
 * Only glTF hands back PBR materials. OBJ, FBX and 3DS all arrive as
 * MeshPhongMaterial - a pre-PBR model that predates the maths the rest of this
 * file assumes - and the two respond to the same scene in wildly different ways:
 *
 *   - Phong does not conserve energy. Its diffuse term is albedo x light, with no
 *     1/pi, so the rig in addLights (ambient + key + fill) lands roughly three
 *     times as much light on a Phong surface as on a Standard one of the same
 *     colour. That alone is most of the "some models are much brighter" report.
 *   - Phong is not lit by `scene.environment` on the same terms, so the site
 *     owner's environment slider moved the glTF models and barely touched the
 *     rest. Two files, one set of sliders, two different meanings.
 *   - An OBJ's invented material is pure white on top of that, which clips.
 *
 * Converting at parse time - once per file, on the cached master, before any
 * clone is handed out - means the lighting settings, the per-product brightness
 * override and the tone mapping curve all mean exactly one thing regardless of
 * what the admin uploaded.
 *
 * The material NAME is carried across untouched, because it is the contract the
 * fabric configurator matches on (see applyFabricPaint). Materials that are
 * already Standard or Physical are left alone, as are the Basic materials a glTF
 * uses to say "do not light this at all" (KHR_materials_unlit) and the Line and
 * Points materials OBJLoader hands back for non-mesh geometry - converting any of
 * those would override an intent rather than translate one.
 *
 * Exported for its test rather than for callers: this is a silent visual change,
 * the kind nothing else in the suite would notice going wrong, and the material
 * NAME surviving the swap is a contract a future edit here could break without
 * anything failing until a shopper's fabric picker quietly stopped painting.
 */
export async function normaliseMaterials(root: Object3D, format: P3dFormat): Promise<void> {
  const { Color, MeshStandardMaterial } = await import('three')

  // One source material commonly backs many meshes - OBJLoader shares a single
  // default across the whole file. Converting per mesh would multiply that into
  // one material per mesh and, worse, break the sharing the clone step in
  // loadModel relies on to stay cheap.
  const converted = new Map<Material, Material>()

  const convert = (source: Material): Material => {
    const cached = converted.get(source)
    if (cached) return cached

    const src = source as Material & Record<string, unknown>
    if (src.isMeshPhongMaterial !== true && src.isMeshLambertMaterial !== true) return source

    const next = new MeshStandardMaterial()
    next.name = source.name

    // Shininess is Phong's specular exponent; Standard wants a roughness. This is
    // the usual inversion between the two, and Lambert (no shininess at all) is
    // fully diffuse by definition. Clamped off zero because a roughness of 0 is a
    // mirror, which no Phong material ever meant to be.
    const shininess = typeof src.shininess === 'number' ? src.shininess : null
    next.roughness = shininess === null ? 1 : Math.min(1, Math.max(0.05, Math.sqrt(2 / (shininess + 2))))
    // Never guessed from the source's specular colour. Metalness 1 removes the
    // diffuse term entirely, so a wrong guess renders the part black rather than
    // slightly off - the same failure the missing environment caused (see
    // addLights). Nothing in a Phong material states "this is metal", so we do
    // not claim it does.
    next.metalness = 0

    if (src.color instanceof Color) next.color.copy(src.color)
    if (src.emissive instanceof Color) next.emissive.copy(src.emissive)
    if (typeof src.emissiveIntensity === 'number') next.emissiveIntensity = src.emissiveIntensity

    // An OBJ's material describes nothing, so the file's values here are the
    // loader's defaults rather than anyone's intent - replaced with ours. A FBX or
    // 3DS material was authored, so its colour and sheen are carried as they are.
    if (format === 'obj') {
      next.color.setHex(UNDESCRIBED_COLOUR)
      next.roughness = UNDESCRIBED_ROUGHNESS
    }

    // Texture slots that mean the same thing in both models. specularMap has no
    // Standard equivalent (its nearest, an inverted roughnessMap, would need the
    // texture rebuilt rather than referenced) and is dropped; envMap is dropped
    // because scene.environment supplies one for every model here.
    for (const slot of ['map', 'alphaMap', 'aoMap', 'bumpMap', 'displacementMap', 'emissiveMap', 'lightMap', 'normalMap'] as const) {
      const texture = src[slot]
      if (texture) Object.assign(next, { [slot]: texture })
    }
    for (const scalar of ['aoMapIntensity', 'bumpScale', 'displacementScale', 'displacementBias', 'lightMapIntensity', 'normalMapType'] as const) {
      if (src[scalar] !== undefined) Object.assign(next, { [scalar]: src[scalar] })
    }
    if (src.normalScale) next.normalScale.copy(src.normalScale as { x: number; y: number })

    // Base-material state that has nothing to do with the lighting model and must
    // survive the swap. flatShading and vertexColors matter most: OBJLoader sets
    // both from the file itself, so dropping them would smooth a faceted model and
    // grey out a vertex-coloured one.
    for (const flag of [
      'alphaTest', 'alphaToCoverage', 'blending', 'clipIntersection', 'clipShadows', 'colorWrite',
      'depthTest', 'depthWrite', 'dithering', 'flatShading', 'fog', 'opacity', 'premultipliedAlpha',
      'shadowSide', 'side', 'toneMapped', 'transparent', 'vertexColors', 'visible', 'wireframe',
    ] as const) {
      if (src[flag] !== undefined) Object.assign(next, { [flag]: src[flag] })
    }
    next.userData = source.userData

    // The discarded material never reached a renderer, so this frees nothing on
    // the GPU; it is here so anything listening for the material's disposal hears
    // about it rather than holding a reference to something now unreachable. Its
    // textures are deliberately NOT disposed - they were just handed to `next`.
    source.dispose()

    converted.set(source, next)
    return next
  }

  root.traverse((child) => {
    const mesh = child as Object3D & { material?: Material | Material[] }
    if (!mesh.material) return
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(convert) : convert(mesh.material)
  })
}

export async function loadModel(url: string, format: P3dFormat): Promise<Object3D> {
  let entry = cache.get(url)
  if (!entry) {
    // A failed load must not poison the cache: a shopper who reopens the tab
    // after their connection came back should get a fresh attempt, not the old
    // rejection handed straight back.
    entry = parse(url, format).catch((error) => {
      cache.delete(url)
      throw error
    })
    cache.set(url, entry)
  }
  // Every caller gets its own copy. The cached object is a shared parse result;
  // handing the same instance to two scenes would have them fight over one
  // transform, so the thumbnail and the stage would drag each other around.
  //
  // The copy is SkeletonUtils.clone, not Object3D.clone, and the difference is a
  // rigged model rendering at all. Object3D.clone copies a SkinnedMesh but leaves
  // its skeleton bound to the MASTER's bones - and a skinned mesh in 'attached'
  // bind mode cancels its own world transform every frame and draws purely from
  // its bones' world matrices. The master sits in the cache, never in a scene, so
  // its bones never move: the clone ignored the pivot's idle turn, the drag, AND
  // the mixer (which was animating the clone's own orphaned bone copies) - a
  // bone-animated GLB arrived frozen solid while plain files spun happily.
  // SkeletonUtils.clone is the same deep clone plus a rebind of each skinned mesh
  // to its own cloned bones, and is a plain clone for models with no rig.
  //
  // Materials get their own clones too, because Object3D.clone(true) SHARES them
  // by reference - and applyFabricPaint mutates material.map in place. Shared,
  // painting the stage viewer's seat painted the cached master and every
  // thumbnail cloned from it, and the next clone of the same file arrived
  // pre-painted in whatever colour the last viewer left on it - stale fabric on
  // a product-level model that was never meant to be painted at all. Materials
  // are small CPU-side state, so cloning them is cheap; the textures they point
  // at stay shared, which is both the expensive part and the safe part (nothing
  // here mutates a texture in place - a paint swaps the reference).
  const { clone: cloneWithSkeleton } = await import('three/examples/jsm/utils/SkeletonUtils.js')
  const instance = cloneWithSkeleton(await entry)
  instance.traverse((child) => {
    reattachSpotTarget(child)
    const mesh = child as Object3D & { material?: Material | Material[] }
    if (!mesh.material) return
    mesh.material = Array.isArray(mesh.material)
      ? mesh.material.map((m) => m.clone())
      : mesh.material.clone()
  })
  return instance
}

/**
 * Re-hang a cloned spotlight's aim point on the light itself. A file's own lights
 * (glTF KHR_lights_punctual, which GLTFLoader turns into SpotLights) aim at a
 * `target` the loader parks as the light's child at (0, 0, -1). SpotLight.copy -
 * which every clone runs - replaces `target` with a DETACHED clone that is in no
 * scene graph, so its world matrix is frozen wherever the cached master had it,
 * while the light itself moves with the framed, scaled model. The light then aims
 * at a stale point: a booth's downlight ended up pointing up into the ceiling a
 * centimetre above it and painted a white disc there. Adding the target back as
 * the light's child makes it follow the light again; its local (0, 0, -1) is
 * already right. Exported for its test.
 */
export function reattachSpotTarget(node: Object3D): void {
  const spot = node as Object3D & { isSpotLight?: boolean; target?: Object3D }
  if (!spot.isSpotLight || !spot.target || spot.target.parent) return
  spot.add(spot.target)
}

/**
 * Warm the model cache for a url WITHOUT cloning the result. A background preload
 * (see lib/preload.ts) only wants the fetch + parse done and held in the cache, so
 * that a later real loadModel() for the same url clones from memory rather than
 * waiting on the network - which is the few-second lag a variation switch otherwise
 * pays. Deliberately shares loadModel's cache and its "hold the promise" trick, so a
 * real load landing mid-preload awaits the same parse rather than racing a second.
 *
 * Best-effort: any failure is swallowed. A model that cannot be reached now must not
 * surface from a background task the shopper never asked for; the cache does not keep
 * the rejection (see loadModel), so the real load retries and reports it then.
 */
export async function prefetchModel(url: string, format: P3dFormat): Promise<void> {
  // This browser cannot make a WebGL context (see lib/webgl-support.ts), so no model
  // can be drawn on it. Warming the rest would download every variant's file
  // for nothing. A viewer asking for a model directly still goes through loadModel.
  if (isWebglUnavailable()) return
  try {
    let entry = cache.get(url)
    if (!entry) {
      entry = parse(url, format).catch((error) => {
        cache.delete(url)
        throw error
      })
      cache.set(url, entry)
    }
    await entry
  } catch {
    // Swallowed on purpose - see the note above.
  }
}

// Fabric textures cached by url, so re-selecting a colour is instant - no second
// fetch, no second decode. The MASTER texture stays here and is never disposed: a
// fabric range is a few dozen colours, which is a bounded, acceptable cache. Each
// application clones the master (see applyFabricPaint), so a viewer owns a Texture
// it can set its own tiling on and dispose when it swaps colour, without touching
// the shared master another viewer may still be holding. Same "hold the promise"
// trick as the model cache above, so concurrent callers share one load.
const textureCache = new Map<string, Promise<Texture>>()

// The anisotropy the fabric clones ask for. Higher than any current GPU ceiling
// on purpose: three clamps it to getMaxAnisotropy() at upload, so this asks for
// "the GPU's best" without needing the renderer to read that ceiling here - which
// the repaint path (applyFabricPaint from a colour change) does not have to hand.
const MAX_ANISOTROPY = 16

/**
 * The `<img>` already on the page showing this exact picture, when there is one and it
 * is safe to hand to the GPU.
 *
 * On a fabric product the shopper has been looking at these pictures since the page
 * loaded: the colour picker renders every swatch as a thumbnail. Painting one is then a
 * second fetch of a file the browser has already downloaded AND decoded, and the decode
 * is not free - a swatch photograph is a full-size image being shown at 28px. Adopting
 * the element hands three the finished bitmap, so the pick costs the GPU upload and
 * nothing else.
 *
 * Three conditions, each of which is a real failure if skipped:
 *
 *  - Finished loading. An element still in flight has no pixels, and one that failed
 *    reports a natural width of 0.
 *  - CORS-clean. WebGL refuses to upload a cross-origin image the browser did not fetch
 *    with CORS, and it throws rather than drawing something wrong - which would take the
 *    whole paint with it. `crossOrigin` reflects the attribute the element carried when
 *    its load started, which is the only thing that makes the pixels readable; a
 *    same-origin picture is readable regardless.
 *  - Same url. Compared against both `src` and `currentSrc`, since a responsive image
 *    picked from a srcset is showing a DIFFERENT file from the one we were asked for.
 *
 * Null whenever the page has no such element, which is the ordinary case for a
 * thumbnail warming a colour the shopper has not scrolled to yet - the loader below
 * then fetches it as it always did.
 */
function adoptablePageImage(url: string): HTMLImageElement | null {
  if (typeof document === 'undefined') return null
  let sameOrigin = false
  try {
    sameOrigin = new URL(url, location.href).origin === location.origin
  } catch {
    return null
  }
  for (const image of Array.from(document.images)) {
    if (image.currentSrc !== url && image.src !== url) continue
    if (!image.complete || image.naturalWidth === 0) continue
    if (!sameOrigin && image.crossOrigin !== 'anonymous' && image.crossOrigin !== 'use-credentials') continue
    return image
  }
  return null
}

async function loadTexture(url: string): Promise<Texture> {
  let entry = textureCache.get(url)
  if (!entry) {
    const three = await import('three')
    const adopted = adoptablePageImage(url)
    if (adopted) {
      // Exactly what TextureLoader builds once its own fetch lands - a Texture wrapping
      // the image, marked for upload - minus the fetch and the decode. Every paint
      // clones this master and the clones share its source, so the picture reaches the
      // GPU once however many parts are painted from it.
      const texture = new three.Texture(adopted)
      texture.needsUpdate = true
      entry = Promise.resolve(texture)
    } else {
      // A failed load must not poison the cache, so a reselect after the connection
      // came back gets a fresh attempt rather than the old rejection handed back.
      entry = new three.TextureLoader().loadAsync(url).catch((error) => {
        textureCache.delete(url)
        throw error
      })
    }
    textureCache.set(url, entry)
  }
  return entry
}

/**
 * Warm the fabric texture cache for a url, for the same background preload. loadTexture
 * already holds the master keyed by url and never poisons the cache on failure, so this
 * is a fire-and-forget wrapper that swallows a preload-time failure: a real paint for
 * that colour will retry and, if it still cannot fetch, simply leaves the slot
 * unpainted rather than surfacing an error the shopper never asked for.
 */
export async function prefetchTexture(url: string): Promise<void> {
  // Same reasoning as prefetchModel: a fabric texture is only ever painted onto a model.
  if (isWebglUnavailable()) return
  try {
    await loadTexture(url)
  } catch {
    // Swallowed on purpose - see the note above.
  }
}

// The fields a paint touches, on the one material shape both this module's paint and
// reset paths need: the two baseColor ones, and the two that decide how the surface
// catches the light. Structural rather than three's Material, because the traverse
// hands back `unknown` material slots and this is the whole of what either path reads
// or writes.
type PaintableMaterial = {
  name?: string
  map?: Texture | null
  roughness?: number
  roughnessMap?: Texture | null
  color?: {
    r: number
    g: number
    b: number
    copy: (c: unknown) => void
    setRGB: (r: number, g: number, b: number) => void
  }
  needsUpdate?: boolean
}

// The look each material had before the configurator first painted it: the map the
// file shipped with, and the tint that came with it. Recorded at the moment of the
// first paint, so a slot the configurator later has nothing to say about can be
// handed back exactly as the model's author left it (see resetFabricPaint).
//
// Kept in a WeakMap keyed on the material OBJECT rather than on material.userData,
// because a Texture reference cannot survive userData: three deep-copies userData
// through JSON on Material.copy, which would flatten the texture into a plain
// object. The WeakMap also lets go of an entry with the material it describes, so a
// disposed model leaves nothing behind here.
const originalPaint = new WeakMap<
  object,
  {
    map: Texture | null
    colour: [number, number, number] | null
    // Null on a material with no PBR roughness at all (a Basic or Lambert one, which
    // the loaders can still hand back), which is also the case where there is no
    // finish to change and nothing to put back.
    roughness: number | null
    roughnessMap: Texture | null
  }
>()

// First write wins: what is recorded must be the FILE's own look, never a previous
// paint's, or reverting would hand back the last colour instead of the original.
function recordOriginalPaint(mat: PaintableMaterial): void {
  if (originalPaint.has(mat)) return
  originalPaint.set(mat, {
    map: mat.map ?? null,
    colour: mat.color ? [mat.color.r, mat.color.g, mat.color.b] : null,
    roughness: typeof mat.roughness === 'number' ? mat.roughness : null,
    roughnessMap: mat.roughnessMap ?? null,
  })
}

/**
 * Give a material the sheen its swatch asks for - or hand back the finish the model's
 * author gave it, when the swatch asks for none.
 *
 * `gloss` is the swatch's own reading (see detectGloss): 0 for a material that says
 * nothing about how it catches the light, up to 1 for a mirror. It becomes a
 * roughness, which is the same scale the other way round, clamped off 0 because a
 * perfectly smooth dielectric is a pinprick highlight on a black surface rather than
 * the soft sheen a leather actually has.
 *
 * The material's roughnessMap has to go with it: three MULTIPLIES the scalar by the
 * map's green channel, so a part authored as cloth carries a map that would hold it
 * matte however low the number goes - the seat would stay flat while the piping
 * beside it shone, which reads as a rendering fault rather than as leather. Recorded
 * first and restored below, exactly as the base colour map is.
 *
 * The unglossed direction is not a no-op: the repaint path reuses the same material,
 * so a shopper moving from the leather to the wool has to get the wool's own finish
 * back and not the leather's. Restoring on every paint is what makes that automatic.
 */
function applyGloss(mat: PaintableMaterial, gloss: number): void {
  // Nothing with a roughness to set - the surface has no PBR response to change, and
  // writing the property onto it would only invent one three will not read.
  if (typeof mat.roughness !== 'number') return
  const original = originalPaint.get(mat)
  if (gloss <= 0) {
    if (original?.roughness !== null && original?.roughness !== undefined) mat.roughness = original.roughness
    if (original) mat.roughnessMap = original.roughnessMap
    return
  }
  mat.roughness = Math.min(1, Math.max(0.08, 1 - gloss))
  mat.roughnessMap = null
}

/**
 * Hand a named material slot back the look it had before the configurator painted it.
 *
 * The counterpart to applyFabricPaint, for the case where a variation resolves to no
 * paint for a part the PREVIOUS variation did paint. The resolver drops a slot it
 * cannot settle - an option value with no swatch picture behind it, a part whose
 * colour is simply not chosen on this combination - and the repaint path only walks
 * the slots it is given, so without this the material silently kept the outgoing
 * variation's texture. That is worse than showing nothing: the shopper is looking at
 * a chair back in a colour they did not pick and, in the case that found this, one
 * that is not even sold in that combination. Reverting shows the file's own finish -
 * neutral, and the same thing an unconfigured part has always shown.
 *
 * A no-op for a material this viewer never painted, and for a name the model does not
 * carry, so it is safe to call speculatively.
 */
export function resetFabricPaint(model: Object3D, materialName: string): void {
  model.traverse((child) => {
    const mesh = child as Object3D & { material?: unknown }
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    for (const material of materials) {
      const mat = material as PaintableMaterial
      if (mat.name !== materialName) continue
      const original = originalPaint.get(mat)
      // Never painted, so there is nothing to undo and no record of what to undo it
      // to. Leaving it alone is right: the material is already as the file has it.
      if (!original) continue
      mat.map = original.map
      if (original.colour && mat.color) mat.color.setRGB(...original.colour)
      // The finish too, or a part that was last painted a leather keeps its sheen
      // while losing its colour - the one combination that looks least like anything
      // the file ever shipped as.
      applyGloss(mat, 0)
      mat.needsUpdate = true
    }
  })
}

/**
 * Paint one named material slot: either with an external texture at a given tile
 * repeat and rotation, or - when the slot carries a flat `colour` - with that colour
 * and no texture at all. The baseColor (`map`/`color`) is replaced, and the finish
 * (`roughness`/`roughnessMap`) where the slot's `gloss` asks for one; the material's
 * normalMap and the rest are left untouched, so the surface keeps the model's own
 * relief and only its colour, weave and shine change.
 *
 * `gloss` is how shiny the swatch itself reads (see detectGloss) - it is what lets a
 * range with a leather option in it run off ONE model file, rather than a second copy
 * of the same geometry existing solely to carry a shinier material. Absent or 0, the
 * part keeps the finish its author gave it, which is what every paint did before.
 *
 * Matches by the glTF material NAME, not a mesh index: that name is the contract
 * between a saved config and the file (see lib/db/fabric-config.ts). One glTF
 * material can back several meshes (a loader splits a multi-primitive mesh into one
 * material each), so every material carrying the name is painted with one shared
 * clone.
 *
 * Returns the Texture it set - or null when the model has no material of that name -
 * so the caller can dispose it when it swaps it out. The caller owns that disposal;
 * the shared master in the cache above is not ours to free here.
 *
 * `autoScale` is the standing repair for a model the saved config has never measured
 * (see measureFabricRepeat): the two terms the resolver could not supply are the two
 * this side can read straight off the loaded mesh, so it does, rather than falling
 * back to repeat 1 and quietly showing the weave at the wrong size.
 */
export async function applyFabricPaint(
  model: Object3D,
  paint: {
    materialName: string
    textureUrl: string
    colour?: string | null
    repeat: number
    rotationDeg?: number
    gloss?: number
    autoScale?: FabricAutoScale | null
  },
): Promise<Texture | null> {
  const three = await import('three')

  // A flat colour has no texture to fetch, tile or turn. The material's baseColour
  // MAP has to go with it: left in place it would multiply against the new colour
  // and show the file's original weave tinted, rather than the plain finish the
  // admin asked for. Nothing to return - there is no clone for the caller to own -
  // and nothing to dispose here either: the map that was dropped belongs to the
  // cached master this model was cloned from, and is not ours to free (see
  // disposeModel). resetFabricPaint puts it back if the slot is ever unpainted.
  if (paint.colour) {
    const colour = new three.Color(paint.colour)
    model.traverse((child) => {
      const mesh = child as Object3D & { material?: unknown }
      const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
      for (const material of materials) {
        const mat = material as PaintableMaterial
        if (mat.name !== paint.materialName) continue
        recordOriginalPaint(mat)
        mat.map = null
        mat.color?.copy(colour)
        applyGloss(mat, paint.gloss ?? 0)
        mat.needsUpdate = true
      }
    })
    return null
  }

  const master = await loadTexture(paint.textureUrl)
  const rotationRad = ((paint.rotationDeg ?? 0) * Math.PI) / 180
  // Measured here only when the resolver said it could not work the tiling out from
  // what is saved. A calibrated slot keeps the server's number untouched, so nothing
  // that tiles correctly today changes.
  const repeat = paint.autoScale
    ? await measureFabricRepeat(model, paint.materialName, paint.autoScale)
    : paint.repeat

  const build = (existing: Texture | null | undefined): Texture => {
    const tex = master.clone()
    tex.colorSpace = three.SRGBColorSpace
    // Anisotropic filtering, the same treatment applyMaxAnisotropy gives the
    // model's own maps - but this clone REPLACES the material's baseColor after
    // that pass has run, so it would otherwise draw at three's default anisotropy
    // of 1 and wash the weave to a flat, aliased blob the moment the seat tilts or
    // the view zooms out. That is precisely the "fine fabric looks choppy zoomed
    // out, fine zoomed in" the configurator's own textures showed. No renderer is
    // needed to cap it: three clamps anisotropy to the GPU's ceiling at upload
    // (Math.min(texture.anisotropy, getMaxAnisotropy())), so a high constant is
    // safe on any GPU and works for both the build and repaint paths.
    tex.anisotropy = MAX_ANISOTROPY
    tex.wrapS = three.RepeatWrapping
    tex.wrapT = three.RepeatWrapping
    // glTF's UV origin is top-left, so its baseColor maps load flipY=false, while
    // TextureLoader defaults to flipY=true - which would mirror the weave against
    // the model's UVs. Copy the slot's own existing map where there is one (the
    // safest match against an odd export), and default to the glTF convention where
    // there is not.
    //
    // "Existing" may itself be a previous paint (a repaint-in-place after an option
    // change) whose rotation already includes an earlier turn - reading the live
    // values off it would compound that turn every repaint (90 -> 180 -> 270). So
    // the FIRST paint records the file's own transform under userData, and every
    // later paint composes against that record, never the previous paint's output.
    // Plain JSON shapes, because three deep-copies userData via JSON on clone.
    const base = existing?.userData?.p3dBaseTransform ?? (existing
      ? {
          flipY: existing.flipY,
          channel: existing.channel,
          rotation: existing.rotation,
          center: [existing.center.x, existing.center.y],
          offset: [existing.offset.x, existing.offset.y],
        }
      : { flipY: false, channel: 0, rotation: 0, center: [0, 0], offset: [0, 0] })
    tex.flipY = base.flipY
    tex.channel = base.channel
    tex.rotation = base.rotation
    tex.center.set(base.center[0], base.center[1])
    tex.offset.set(base.offset[0], base.offset[1])
    tex.userData.p3dBaseTransform = base
    tex.repeat.set(repeat, repeat)
    // The admin's turn, on top of whatever the model's own map already carried, and
    // about the middle of the tile rather than its corner - a corner pivot slides the
    // pattern off the part as well as turning it, which reads as a bug. Only touched
    // when there is a turn to make, so a part left at 0 keeps the file's own centre.
    if (rotationRad !== 0) {
      tex.center.set(0.5, 0.5)
      tex.rotation = base.rotation + rotationRad
    }
    return tex
  }

  let texture: Texture | null = null
  model.traverse((child) => {
    const mesh = child as Object3D & { material?: unknown }
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    for (const material of materials) {
      const mat = material as PaintableMaterial
      if (mat.name !== paint.materialName) continue
      recordOriginalPaint(mat)
      // Built lazily off the first matched material, then shared with the rest.
      const tex = texture ?? (texture = build(mat.map))
      mat.map = tex
      // The base colour MULTIPLIES the map, so whatever tint the material was
      // carrying would shade the swatch - and the two loaders hand us different
      // tints for the same surface. A glTF's material arrives at white (its
      // baseColorFactor defaults to 1,1,1), while a model that shipped without
      // materials was given UNDESCRIBED_COLOUR by normaliseMaterials, which is
      // deliberately below white. One swatch on the two files therefore drew ~40%
      // darker on the OBJ than on the glTF beside it - the same picture, two
      // finishes, which is exactly what the configurator promises it will not do.
      // A painted slot means the swatch and nothing else, so the tint goes.
      //
      // Also what un-paints a slot switched from a flat colour to a texture: the
      // branch above writes that colour into `color`, and the repaint path reuses
      // the same material.
      mat.color?.setRGB(1, 1, 1)
      applyGloss(mat, paint.gloss ?? 0)
      mat.needsUpdate = true
    }
  })

  return texture
}

/**
 * The shop facts a tile repeat needs that CANNOT be read off the mesh: the product's
 * real size along the scale axis, and how much real fabric one swatch picture covers.
 * Both are things a shop states about itself, so a missing one leaves the weave at
 * repeat 1 and always did - there is nothing here to measure our way out of.
 *
 * The two terms this deliberately leaves out - the model's extent in its own units,
 * and the material's texel density - are properties OF THE FILE, and so are measured
 * from the file (see measureFabricRepeat) rather than read from a saved config.
 */
export type FabricAutoScale = {
  realCm: number
  scaleAxis: 'height' | 'width'
  swatchCm: number
}

/** Cache key on a model clone, so a repaint does not re-walk the geometry. */
type MeasuredModel = Object3D & { userData: { p3dMeasured?: Record<string, number> } }

/**
 * The tile repeat for a model the saved config carries no measurement for, worked
 * out from the mesh in front of us.
 *
 * The same formula as tileRepeat in lib/fabric/resolve.ts, with the two measured
 * terms taken live instead of out of the config. This exists because those two terms
 * are the ones that GO MISSING: they are written only when an admin presses Detect
 * and saves, so a model attached afterwards has none, and every fabric surface on
 * that one variation silently dropped to repeat 1 - the colours all still painted,
 * so nothing looked broken except the size of the weave. Measuring here means
 * attaching a model is enough on its own, which is what an admin reasonably expects
 * of a file whose size the viewer can see perfectly well for itself.
 *
 * Density is measured per MODEL rather than taken from the config's stored number,
 * which is measured from one chosen model and shared across all of them: a file
 * unwrapped differently to its siblings would otherwise be tiled by a density that
 * belongs to a different mesh. There is no calibration to preserve on this path by
 * definition, so the file's own answer is strictly the better one.
 *
 * Cached on the model clone: a shopper changing options repaints the same object
 * repeatedly, and the answer cannot change between repaints of one file.
 */
export async function measureFabricRepeat(
  model: Object3D,
  materialName: string,
  scale: FabricAutoScale,
): Promise<number> {
  const cache = (model as MeasuredModel).userData
  const key = `${scale.scaleAxis}:${materialName}`
  cache.p3dMeasured ??= {}
  const hit = cache.p3dMeasured[key]
  if (hit !== undefined) return hit

  const units = scale.scaleAxis === 'width' ? await measureModelWidth(model) : await measureModelHeight(model)
  const density = await measureTexelDensity(model, materialName)
  const repeat = scale.realCm / (units * density * scale.swatchCm)
  // Same guard as tileRepeat: a model with no UVs on that material measures 0, and a
  // degenerate result must leave the weave alone rather than scale it by an infinity.
  const safe = Number.isFinite(repeat) && repeat > 0 ? repeat : 1
  cache.p3dMeasured[key] = safe
  return safe
}

/**
 * The unique glTF material names in a model. The fabric configurator offers these
 * as the slot options, since a material name is the contract between a saved config
 * and the file (see applyFabricPaint).
 */
export function collectMaterialNamesFrom(model: Object3D): string[] {
  const names = new Set<string>()
  model.traverse((child) => {
    const mesh = child as Object3D & { material?: unknown }
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    for (const material of materials) {
      const name = (material as { name?: string }).name
      if (name) names.add(name)
    }
  })
  return [...names]
}

/**
 * The model's bounding-box height (its Y extent) in the model's OWN units,
 * world-space. One of the two numbers the fabric configurator measures from the
 * mesh at config time: paired with the product's real height (a per-variation
 * attribute value) it fixes the model's real-world scale, which the file itself
 * does not reliably state - the same mm-vs-metres ambiguity frameModel works around.
 *
 * PRECISE - that second argument to setFromObject - and it has to be. Box3's default
 * is the cheap form: it takes the eight CORNERS of each mesh's own bounding box and
 * transforms those, which is exact only while every node's rotation is a multiple of
 * 90 degrees. Rotate a part off-axis and the axis-aligned box drawn round those
 * corners is legitimately larger than the geometry inside it - up to 30%, and three
 * supplier desks in this catalogue were out by 28%.
 *
 * Nothing showed it, because the inflation cancels itself everywhere except the one
 * place it matters. Fabric tiling divides the product's real size by THIS number, so
 * an oversized measurement and an oversized divisor agree and the weave stays
 * perfect. AR does not: it scales the model's live box to the real height, so an
 * inflated box renders the product SHORT by exactly the excess - a desk placed in
 * someone's room at 64cm instead of 82cm, with every other check green.
 *
 * The cost is a walk of the vertices instead of eight points. That is paid at config
 * time (an admin pressing Detect) and once per model on the autoScale fallback, where
 * the answer is cached on the clone - never per frame.
 */
export async function measureModelHeight(model: Object3D): Promise<number> {
  const { Box3, Vector3 } = await import('three')
  return new Box3().setFromObject(model, true).getSize(new Vector3()).y
}

/**
 * The model's bounding-box width (its X extent) in the model's OWN units,
 * world-space. The alternative to the height above: a product whose height is the
 * same across every variation while the width is not - a bench, a sideboard, a run
 * of worktop - has its real-world scale pinned far more usefully by its width, and
 * a shop that records one dimension per variation should not have to record a second
 * just to satisfy the configurator.
 *
 * X, not "the widest horizontal side": width means left-to-right as the model was
 * exported, and quietly taking whichever of X and Z happened to be larger would scale
 * a deep, narrow cabinet by its depth without ever saying so. A file exported lying on
 * its side is a file to re-export, not a case to guess at.
 *
 * Precise for the same reason as measureModelHeight - see the note there.
 */
export async function measureModelWidth(model: Object3D): Promise<number> {
  const { Box3, Vector3 } = await import('three')
  return new Box3().setFromObject(model, true).getSize(new Vector3()).x
}

/**
 * The texel density of a named material: UV units per model-unit (linear),
 * area-weighted across every triangle carrying that material. This is how the
 * material's texture is stretched over its geometry, and the other number the
 * configurator measures at config time (see tileRepeat in lib/fabric/resolve.ts).
 *
 * Measured per triangle, NEVER from the global UV bounding box: a real product model
 * is unwrapped into islands scattered across UV space, so the span is meaningless
 * while the per-triangle ratio of texture area to real (world-space) area is exact -
 * the lesson the flat-weave saga in FIELD_NOTES paid for. 3D area is taken in world
 * space, so a node scale on the mesh counts; UV area is the raw geometry UVs, since
 * the tile repeat applyFabricPaint later sets REPLACES any KHR_texture_transform
 * rather than compounding with it.
 *
 * Returns 0 when the material is absent or its meshes carry no UVs, which the config
 * stores as "not measured" and tileRepeat treats as uncalibrated.
 */
export async function measureTexelDensity(model: Object3D, materialName: string): Promise<number> {
  const { Vector3 } = await import('three')
  model.updateMatrixWorld(true)

  const pa = new Vector3()
  const pb = new Vector3()
  const pc = new Vector3()
  const eab = new Vector3()
  const eac = new Vector3()
  const cross = new Vector3()
  let uvArea = 0
  let worldArea = 0

  model.traverse((child) => {
    const mesh = child as Object3D & {
      isMesh?: boolean
      geometry?: BufferGeometry
      material?: Material | Material[]
      matrixWorld: Matrix4
    }
    if (!mesh.isMesh || !mesh.geometry) return
    const geometry = mesh.geometry
    if (!geometry.hasAttribute('position') || !geometry.hasAttribute('uv')) return

    const position = geometry.getAttribute('position')
    const uv = geometry.getAttribute('uv')
    const index = geometry.index
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    const refCount = index ? index.count : position.count
    const vertexAt = (i: number): number => (index ? index.getX(i) : i)

    // A multi-material mesh splits its triangles into groups by materialIndex, so
    // only the groups whose material carries the name count. A plain single-material
    // mesh (what GLTFLoader gives) has no groups, so treat it as one group over
    // material[0].
    const groups = geometry.groups.length > 0 ? geometry.groups : [{ start: 0, count: refCount, materialIndex: 0 }]

    for (const group of groups) {
      const material = materials[group.materialIndex ?? 0]
      if (!material || material.name !== materialName) continue
      const stop = Math.min(group.start + group.count, refCount)
      for (let i = group.start; i + 3 <= stop; i += 3) {
        const i0 = vertexAt(i)
        const i1 = vertexAt(i + 1)
        const i2 = vertexAt(i + 2)

        pa.fromBufferAttribute(position, i0).applyMatrix4(mesh.matrixWorld)
        pb.fromBufferAttribute(position, i1).applyMatrix4(mesh.matrixWorld)
        pc.fromBufferAttribute(position, i2).applyMatrix4(mesh.matrixWorld)
        worldArea += 0.5 * cross.crossVectors(eab.subVectors(pb, pa), eac.subVectors(pc, pa)).length()

        const ax = uv.getX(i0)
        const ay = uv.getY(i0)
        const bx = uv.getX(i1)
        const by = uv.getY(i1)
        const cx = uv.getX(i2)
        const cy = uv.getY(i2)
        uvArea += 0.5 * Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay))
      }
    }
  })

  if (worldArea <= 0 || uvArea <= 0) return 0
  return Math.sqrt(uvArea / worldArea)
}

/**
 * Centre a model on the origin and scale it to a predictable size, then drop it
 * into the scene. Models arrive in wildly different units - a chair authored in
 * millimetres and one authored in metres differ by a thousand - so framing by the
 * model's own bounding box is the only way one camera position suits them all.
 * Without this, half of what an admin uploads renders as either a speck or an
 * invisible wall of polygons filling the near plane.
 *
 * Returns the PIVOT the model now hangs off, not the model: rotate that. The
 * model's own origin is wherever the exporter left it, which for a real product
 * file is nowhere near the middle of the thing - the Chiro Plus's chair sits a
 * metre and a half off its file's origin, because the authoring tool wrote out
 * the whole showroom's coordinates. Turning the model itself therefore swings it
 * round a point out in space like a rider on a carousel: it leaves the frame
 * entirely and comes back, which is why the thumbnails looked empty most of the
 * time. Centring inside a pivot puts the axis through the model's own middle, so
 * turning it looks like turning it.
 */
export async function frameModel(scene: Scene, model: Object3D, fitTo = 2): Promise<Object3D> {
  const { Box3, Group, Vector3 } = await import('three')
  const size = new Box3().setFromObject(model).getSize(new Vector3())

  const largest = Math.max(size.x, size.y, size.z)
  // A degenerate box (an empty or unparseable model) would divide by zero and
  // scale the thing to infinity, so leave it alone and let it render as whatever
  // it is rather than as NaN.
  //
  // MULTIPLIED into whatever scale the root already carries, never assigned over
  // it. The box above was measured in WORLD space, so it already has that scale
  // baked in - assigning `fitTo / largest` throws the old factor away and leaves
  // the model out by exactly it. FBXLoader is where this bites: it puts the
  // file's unit conversion on the root it hands back (a centimetre file arrives
  // scaled 100), so a desk measuring 160 world units was reset from 100 to
  // 0.0125 and drew at 1/100th of the intended size - a single grey pixel in the
  // middle of an empty stage, with no error anywhere to say why. GLTFLoader
  // returns a scale of 1, which is why every GLB looked fine and hid this.
  //
  // Multiplying also preserves a non-uniform root scale, which assigning would
  // flatten into a cube of the wrong proportions.
  if (largest > 0 && Number.isFinite(largest)) model.scale.multiplyScalar(fitTo / largest)

  // Re-measured after scaling rather than multiplying the old centre through:
  // the two agree for a plain scale and stop agreeing the moment a loader hands
  // back a model with a transform already on its root, which FBX routinely does.
  const centre = new Box3().setFromObject(model).getCenter(new Vector3())
  model.position.sub(centre)

  const pivot = new Group()
  pivot.add(model)
  scene.add(pivot)
  return pivot
}

/**
 * Turn anisotropic texture filtering up to the GPU's maximum for every texture in
 * a model. three loads textures at anisotropy 1 - its own default, and the one
 * thing GLTFLoader never sets - which means any surface seen at a grazing angle
 * samples a heavily-downsampled mip and washes its detail out to a single flat
 * colour. A chair's seat and back are exactly that: large, and mostly viewed
 * obliquely as the model turns. A fine fabric weave is the first thing to
 * disappear, leaving one blob of colour where the texture should be. Tone mapping
 * (Filmic and friends) does nothing for this - it remaps brightness, not sharpness.
 *
 * Every other viewer (Blender, macOS Quick Look, the pCon catalogue) filters this
 * way as a matter of course; without it we drew the same file softer than the
 * software it was authored in - the same "we were the odd one out" story as the
 * missing environment that turned chrome black.
 *
 * Needs the renderer only to ask the GPU its ceiling (getMaxAnisotropy, typically
 * 16). It costs nothing at draw time beyond a sampler flag: no extra geometry, no
 * bigger texture, just a better read of the one already uploaded. Applied to every
 * map, not only the base colour, so a normal map's relief holds up at an angle too.
 */
export function applyMaxAnisotropy(model: Object3D, renderer: WebGLRenderer): void {
  const max = renderer.capabilities.getMaxAnisotropy()
  // 1 means the GPU offers no anisotropic filtering (or is capped to none); there
  // is nothing to raise, and writing it back would only force a pointless re-upload.
  if (max <= 1) return
  model.traverse((child) => {
    const mesh = child as Object3D & { material?: unknown }
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    for (const material of materials) {
      const m = material as Record<string, unknown>
      // Same structural probe disposeModel uses: the loaders hand back materials
      // whose texture slots (map, normalMap, roughnessMap, …) are the only values
      // flagged isTexture, so walking the properties catches every map by shape
      // rather than naming each one and missing whatever a model happens to carry.
      for (const value of Object.values(m)) {
        const tex = value as { isTexture?: boolean; anisotropy?: number; needsUpdate?: boolean } | null
        if (tex && typeof tex === 'object' && tex.isTexture && tex.anisotropy !== max) {
          tex.anisotropy = max
          // Textures are shared across the clones loadModel hands out, so this may
          // touch one already raised by another mount; the guard above keeps that a
          // no-op. When it does change, needsUpdate re-uploads it once with the new
          // sampler state, then three clears the flag itself.
          tex.needsUpdate = true
        }
      }
    }
  })
}

/**
 * Release the GPU memory ONE MOUNT of a model owns.
 *
 * "One mount", not "the model": loadModel hands every caller a clone, and a clone
 * owns far less than it appears to. SkeletonUtils.clone shares the master's
 * BufferGeometry by reference, and Material.clone shares the master's textures by
 * reference - only the materials themselves are per-clone (see loadModel). So the
 * geometry a mesh points at, and the maps hanging off its materials, belong to the
 * cached master and to every other clone alive on the page.
 *
 * This used to dispose them anyway, which meant a shopper changing an option deleted
 * the GPU buffers the thumbnail strip and the next clone of the same file were still
 * using. three re-uploads geometry and an image-backed texture on the next draw, so
 * it mostly healed itself at the cost of re-uploading a whole model per swap - but a
 * texture three cannot re-upload (one whose pixels only ever existed on the GPU, or
 * whose source image is not complete at that instant) binds its 1x1 EMPTY texture
 * instead, which is opaque black. A model that flashes black for a frame after an
 * option change is exactly that.
 *
 * The masters are held by the module cache for the life of the page either way, so
 * disposing their geometry and textures never freed anything permanently; it only
 * ever bought a re-upload. What genuinely belongs to this mount is the cloned
 * materials, and those are what this frees.
 *
 * Fabric paint clones (see applyFabricPaint) belong to whoever asked for the paint -
 * applyFabricPaint hands the Texture back for exactly that reason - and are disposed
 * by the caller, not here.
 */
export function disposeModel(model: Object3D): void {
  model.traverse((child) => {
    const mesh = child as Object3D & { material?: unknown }
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    for (const material of materials) {
      const m = material as { dispose?: () => void }
      m.dispose?.()
    }
  })
}

/**
 * Retire a renderer and everything keyed to it.
 *
 * `WebGLRenderer.dispose()` frees three's own bookkeeping but deliberately does NOT
 * give the WebGL context back - that needs WEBGL_lose_context, which is what
 * forceContextLoss asks for. Without it a page that stands a renderer up and takes
 * it down again (the thumbnail strip on every option change, the stage viewer on a
 * lost context) leaves one live context behind each time, held only by an orphaned
 * canvas nobody references. Browsers cap live contexts at somewhere around sixteen
 * and force-lose the OLDEST to make room, which on a product page is the stage
 * viewer the shopper is looking at.
 *
 * The environment goes first: it is a PMREM render target built against this very
 * renderer, it has no CPU-side pixels to re-upload from, and it is not something the
 * garbage collector can see.
 *
 * The canvas is finished with afterwards either way - a lost context cannot be
 * restored by asking, so a caller that wants to draw again needs a fresh canvas.
 */
export function disposeRenderer(renderer: WebGLRenderer): void {
  disposeEnvironment(renderer)
  try {
    renderer.forceContextLoss()
  } catch {
    // A context that has already gone (the browser took it, or the extension is
    // absent) is exactly the state this is trying to reach. Nothing to report.
  }
  renderer.dispose()
}

// The environment is generated once per renderer and shared by every scene it
// draws: PMREM is a real cost (it renders and filters a small cubemap), and the
// thumbnail strip builds one scene per thumbnail off a single shared renderer.
// Keyed weakly so a disposed renderer takes its entry with it rather than
// pinning a GPU texture for the life of the page.
const environments = new WeakMap<WebGLRenderer, Texture>()

/**
 * Light a scene the way glTF expects: an image-based environment, plus a gentle
 * directional rig for definition.
 *
 * The environment is not a nicety, it is most of the point. A PBR material with
 * `metallic: 1` has NO diffuse term - a metal's colour is *entirely* what it
 * reflects. Lights alone give it nothing to reflect but a pinprick specular, so
 * without an environment every chrome, steel and aluminium surface renders
 * BLACK. Deskwell's Chiro Plus has a polished chrome base (metallic 1, roughness
 * 0) that came out black on the site and silver in every desktop viewer, which
 * is what put us onto this: measured 9.3 brightness without an environment, 195.4
 * with, and the model file makes no difference either way. Every other viewer
 * (macOS Quick Look, Blender, the pCon catalogue) supplies a default environment
 * as a matter of course; we were the odd one out.
 *
 * `RoomEnvironment` is three's own procedural studio - a few emissive boxes in a
 * white room, built in code. No asset to host, nothing to fetch, no licence.
 *
 * The lights are much weaker than they were. They previously carried the whole
 * scene alone and had to be cranked to do it (ambient 2, key 2.5), which flooded
 * out the very shading that makes a normal map read as texture. With the
 * environment doing the ambient work, these only add direction.
 *
 * Returns the key light so a caller that wants shadows (the stage viewer, never
 * the thumbnails) can turn it into the caster - see addShadowCatcher. The
 * intensities and the environment's contribution are the site owner's, defaulting
 * to the values above.
 */
/**
 * Point a scene at `renderer`'s studio environment, building it if this renderer has
 * not got one yet.
 *
 * Split out of addLights for the one caller that needs the environment WITHOUT the
 * lights: the thumbnail strip recovering from a lost WebGL context (see thumb-stage).
 * A scene that outlives its renderer is still holding the dead renderer's environment
 * texture, which is a GPU allocation on a context that no longer exists - so a
 * recovered strip has to be re-pointed at the new renderer's, and adding a second set
 * of lights while doing it would brighten every thumbnail that survived the loss.
 */
export async function applyEnvironment(
  scene: Scene,
  renderer: WebGLRenderer,
  environmentIntensity: number,
): Promise<void> {
  const { PMREMGenerator } = await import('three')

  let environment = environments.get(renderer)
  if (!environment) {
    const { RoomEnvironment } = await import('three/examples/jsm/environments/RoomEnvironment.js')
    const pmrem = new PMREMGenerator(renderer)
    environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    // The generator's own scratch targets, not the texture it handed back.
    pmrem.dispose()
    environments.set(renderer, environment)
  }
  scene.environment = environment
  // Scales the environment's contribution without rebuilding the PMREM texture,
  // so the cache above still holds and only this scalar changes per scene. This
  // is the dial that decides whether chrome reads as metal or as a black hole.
  scene.environmentIntensity = environmentIntensity
}

export async function addLights(
  scene: Scene,
  renderer: WebGLRenderer,
  lighting: P3dLighting = DEFAULT_LIGHTING,
): Promise<DirectionalLight> {
  const { AmbientLight, DirectionalLight } = await import('three')

  await applyEnvironment(scene, renderer, lighting.environmentIntensity)

  scene.add(new AmbientLight(0xffffff, lighting.ambientIntensity))
  const key = new DirectionalLight(0xffffff, lighting.keyLightIntensity)
  key.position.set(3, 5, 4)
  scene.add(key)
  const fill = new DirectionalLight(0xffffff, lighting.fillLightIntensity)
  fill.position.set(-4, 1, -3)
  scene.add(fill)
  return key
}

// Shadow map size and PCF radius per softness. Bigger map + wider radius is
// softer and costs more; the numbers are picked so 'soft' looks right on a
// product-sized model at the stage's usual on-screen size.
const SHADOW_QUALITY: Record<P3dConfig['shadowSoftness'], { mapSize: number; radius: number }> = {
  sharp: { mapSize: 2048, radius: 1 },
  soft: { mapSize: 1024, radius: 4 },
  softest: { mapSize: 512, radius: 8 },
}

/**
 * Put a shadow under a framed model: a ground plane that catches the key light's
 * shadow and nothing else, plus the renderer and light state that makes the light
 * cast one. Only the stage viewer calls this - a shadow on a 64px thumbnail is
 * cost with nothing to show for it, and the thumbnails spin their pivot, which
 * would drag a baked-in shadow round with them.
 *
 * The plane sits at the model's own base, found from its post-frame bounding box,
 * so it grounds the model rather than floating under or clipping through it. In
 * camera-orbit mode the model and its shadow hold still while the view goes
 * round - what a real object on a surface does. In spin mode the model turns
 * while this plane and the light stay fixed, so the shadow stays anchored here
 * and only its silhouette follows the turning model (the caller keeps the shadow
 * map live for that - see Viewer3d).
 *
 * Returns a teardown for the plane's geometry and material; the caller already
 * disposes the model and renderer, this is the one thing here it did not make.
 */
export async function addShadowCatcher(
  scene: Scene,
  renderer: WebGLRenderer,
  keyLight: DirectionalLight,
  model: Object3D,
  opts: { softness: P3dConfig['shadowSoftness']; opacity: number },
): Promise<() => void> {
  const { Box3, Mesh, PlaneGeometry, ShadowMaterial, Vector3, PCFSoftShadowMap } = await import('three')

  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFSoftShadowMap

  const quality = SHADOW_QUALITY[opts.softness]

  // Every mesh in the model casts, or the shadow is of an empty space. Probed
  // structurally rather than against the Mesh class: the loaders hand back plain
  // Object3D trees and isMesh is the flag three itself checks.
  model.traverse((child) => {
    const mesh = child as { isMesh?: boolean; castShadow: boolean }
    if (mesh.isMesh) mesh.castShadow = true
  })

  const box = new Box3().setFromObject(model)
  const size = box.getSize(new Vector3())
  const centre = box.getCenter(new Vector3())
  // A plane comfortably larger than the model's footprint, so the shadow never
  // falls off its edge, laid flat at the model's base.
  const extent = Math.max(size.x, size.z) * 4 || 4
  const ground = new Mesh(
    new PlaneGeometry(extent, extent),
    // ShadowMaterial is transparent everywhere the shadow is not, so on a
    // transparent stage the plane itself is invisible and only the shadow shows.
    new ShadowMaterial({ opacity: opts.opacity }),
  )
  ground.rotation.x = -Math.PI / 2
  ground.position.set(centre.x, box.min.y, centre.z)
  ground.receiveShadow = true
  scene.add(ground)

  keyLight.castShadow = true
  keyLight.shadow.mapSize.set(quality.mapSize, quality.mapSize)
  keyLight.shadow.radius = quality.radius
  // The shadow camera is orthographic and must contain the model, or the shadow
  // is clipped to a box smaller than the thing casting it. Sized off the model
  // with headroom, near/far spanning the light's distance to the ground.
  const reach = Math.max(size.x, size.y, size.z) * 1.5 || 3
  const cam = keyLight.shadow.camera
  cam.left = -reach
  cam.right = reach
  cam.top = reach
  cam.bottom = -reach
  cam.near = 0.1
  cam.far = reach * 6
  cam.updateProjectionMatrix()

  return () => {
    scene.remove(ground)
    ground.geometry.dispose()
    ground.material.dispose()
  }
}

/**
 * Drop the environment built for `renderer`. Only for a caller that is disposing
 * the renderer itself - the texture outlives the WeakMap entry otherwise, since
 * a GPU allocation is not something the garbage collector can see.
 */
export function disposeEnvironment(renderer: WebGLRenderer): void {
  environments.get(renderer)?.dispose()
  environments.delete(renderer)
}
