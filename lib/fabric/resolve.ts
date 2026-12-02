import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { signAssetUrl } from '@/lib/media/asset-token'
import { getModelsForProductTree } from '@/modules/product-3d-views-for-shop/lib/db/models'
import { MANUAL_SIZE_ID, attributeColourId, optionSizeId, parseHexColour, parseSwatchCm, readColourSource, readSizeSource } from '@/modules/product-3d-views-for-shop/lib/fabric/constants'
import { modelScaleKey } from '@/modules/product-3d-views-for-shop/lib/fabric/calibration'
import { detectGloss } from '@/modules/product-3d-views-for-shop/lib/fabric/finish'
import type { FabricConfig } from '@/modules/product-3d-views-for-shop/lib/db/fabric-config'
import type { FabricBundle } from '@/modules/product-3d-views-for-shop/lib/types'
import type { P3dFormat } from '@/modules/product-3d-views-for-shop/lib/formats'

// Resolving a variant child to the model + fabric paints the viewer should show.
//
// shop-variations (svr_*) and product-attributes-for-shop (pat_*) are OPTIONAL
// companions, never hard dependencies - this module renders a plain product's 3D
// view without either. So everything below talks to their tables through raw SQL
// behind a to_regclass presence probe and never imports from those modules: those
// paths do not exist on an install without them, and a static import would break
// the build there. Same bargain as lib/db/models.ts and product-attributes'
// variations-bridge.ts.

let svrProbe: { value: boolean; at: number } | null = null
let patProbe: { value: boolean; at: number } | null = null
let helpingProbe: { value: boolean; at: number } | null = null
let swatchSizeProbe: { value: boolean; at: number } | null = null
let optionSourceProbe: { value: boolean; at: number } | null = null
let padProbe: { value: boolean; at: number } | null = null
const PROBE_TTL_MS = 30_000

export async function hasVariationsTables(): Promise<boolean> {
  if (svrProbe && Date.now() - svrProbe.at < PROBE_TTL_MS) return svrProbe.value
  const rows = await prisma.$queryRaw<[{ present: boolean }]>`
    SELECT (
      to_regclass('public.svr_variants') IS NOT NULL
      AND to_regclass('public.svr_options') IS NOT NULL
      AND to_regclass('public.svr_option_values') IS NOT NULL
      AND to_regclass('public.svr_variant_values') IS NOT NULL
    ) AS "present"
  `
  const value = Boolean(rows[0]?.present)
  svrProbe = { value, at: Date.now() }
  return value
}

export async function hasAttributeTables(): Promise<boolean> {
  if (patProbe && Date.now() - patProbe.at < PROBE_TTL_MS) return patProbe.value
  const rows = await prisma.$queryRaw<[{ present: boolean }]>`
    SELECT (
      to_regclass('public.pat_attributes') IS NOT NULL
      AND to_regclass('public.pat_attribute_values') IS NOT NULL
      AND to_regclass('public.pat_product_values') IS NOT NULL
    ) AS "present"
  `
  const value = Boolean(rows[0]?.present)
  patProbe = { value, at: Date.now() }
  return value
}

/**
 * Whether product-addons-for-shop is installed, so a product's ACCESSORIES can be
 * offered as colour sources alongside its own options.
 *
 * A combined model - a desk with the pedestal that hangs off it - carries the
 * accessory's materials as well as the product's, and the accessory's finish is
 * chosen on the accessory, not on the product. The storefront has always painted
 * those parts (the add-on's chosen values arrive as `extraValueIds`); what was
 * missing was any way to SET one up, since the dropdowns only ever offered the
 * product's own options. Same optional-companion bargain as the two above: a raw
 * read behind a presence probe, never an import, and no dependency declared.
 */
export async function hasAddonTables(): Promise<boolean> {
  if (padProbe && Date.now() - padProbe.at < PROBE_TTL_MS) return padProbe.value
  const rows = await prisma.$queryRaw<[{ present: boolean }]>`
    SELECT (to_regclass('public.pad_links') IS NOT NULL) AS "present"
  `
  const value = Boolean(rows[0]?.present)
  padProbe = { value, at: Date.now() }
  return value
}

/**
 * Whether the companion attributes module is new enough to let one product use the
 * same attribute more than once (its migration 005: a surrogate id and a
 * `name_override` on each helping, and an `assignment_id` on each ticked value).
 *
 * Probed by column rather than assumed from the table, because this module pins no
 * version of product-attributes-for-shop and an install can be a deploy behind. On
 * an older one the configurator simply offers one entry per attribute, exactly as it
 * always did - so nothing here is a hard dependency.
 */
export async function hasAttributeHelpings(): Promise<boolean> {
  if (helpingProbe && Date.now() - helpingProbe.at < PROBE_TTL_MS) return helpingProbe.value
  const rows = await prisma.$queryRaw<[{ present: boolean }]>`
    SELECT (
      to_regclass('public.pat_product_attributes') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'pat_product_attributes' AND column_name = 'name_override'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'pat_product_values' AND column_name = 'assignment_id'
      )
    ) AS "present"
  `
  const value = Boolean(rows[0]?.present)
  helpingProbe = { value, at: Date.now() }
  return value
}

/**
 * Whether the companion attributes module is new enough for a picture swatch to
 * carry its own real-world size (its migration 007: `swatch_size` on an attribute
 * value).
 *
 * That column is where a swatch's size now comes from: it sits beside the picture it
 * describes rather than in a second attribute whose values happen to be labelled
 * "20x20cm". Probed by column for the same reason as the helpings probe - this module
 * pins no version of product-attributes-for-shop, and an install can be a deploy
 * behind. Absent, every swatch reads as uncalibrated (repeat 1) unless the config
 * still carries an older hand-typed or attribute-read size, which is exactly what
 * such an install had before.
 */
export async function hasSwatchSizes(): Promise<boolean> {
  if (swatchSizeProbe && Date.now() - swatchSizeProbe.at < PROBE_TTL_MS) return swatchSizeProbe.value
  const rows = await prisma.$queryRaw<[{ present: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'pat_attribute_values' AND column_name = 'swatch_size'
    ) AS "present"
  `
  const value = Boolean(rows[0]?.present)
  swatchSizeProbe = { value, at: Date.now() }
  return value
}

/**
 * Whether shop-variations is new enough to record where an option was built from
 * (its migration 004). Only used to spot an option that is really an attribute in
 * disguise, so an install without the columns simply offers both - the same list it
 * would get anyway, since a shop that old has no bridged options to duplicate.
 */
async function hasOptionSources(): Promise<boolean> {
  if (optionSourceProbe && Date.now() - optionSourceProbe.at < PROBE_TTL_MS) return optionSourceProbe.value
  const rows = await prisma.$queryRaw<[{ present: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'svr_options' AND column_name = 'source_provider'
    ) AS "present"
  `
  const value = Boolean(rows[0]?.present)
  optionSourceProbe = { value, at: Date.now() }
  return value
}

// The size-label reader lives in the leaf constants file, so the admin panel - a
// client component - can read a typed size the same way the storefront does without
// dragging Prisma into the browser bundle. Re-exported here because this is where it
// was, and every caller and its tests already know that name.
export { parseSwatchCm }

// An http(s) url is the only thing worth painting: a swatch that is empty, or a
// bare colour token rather than a texture file, would give the loader nothing to
// fetch, so the slot is skipped rather than drawn blank.
function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://')
}

// One selected option value on a variant child, as the composition needs it.
// One variation option value carried by the child. `swatch` paints a material part;
// `label` is the words on the value ("140cm", "Oak"), read when the overall size is
// pointed at a variation option rather than at an attribute - a shop that records
// the size as a chooser on the Variations screen has the number here and nowhere else.
export type SelectedOptionValue = { optionId: string; valueId: string; swatch: string | null; label?: string | null }
// One attribute value in force on a variant child - either ticked on the child
// itself or inherited from the parent product (see resolveFabricForChild). Carries
// both halves of what an attribute value can say: its `label` (the real-world size
// or overall height, read by parseSwatchCm) and its `swatch` (the picture that
// paints a material part).
// Which of the two is used depends on where the config points at the attribute, not
// on the value itself - an "Oak" finish attribute has no useful number in its label
// and a "20x20cm" swatch-size attribute has no picture.
// `assignmentId` is which HELPING of that attribute the value was ticked under, on
// a product that uses the same attribute more than once ("Top material" and "Frame
// material" both off one Material vocabulary). Null on a value written before
// helpings existed, or by an older product-attributes install.
// `swatchSize` is the real-world size of that picture, recorded beside it on the
// attribute value. It is where a fabric's tile scale comes from: the swatch and the
// number describing it are one fact about one material, so pointing a part at the
// material now settles its scale too. Null on a value with no size given, and on
// every value read from a product-attributes install older than its migration 007.
export type ChildSizeValue = {
  attributeId: string
  assignmentId?: string | null
  label: string
  swatch?: string | null
  swatchSize?: string | null
}

/**
 * Whether a child's attribute value answers to the id a config points at.
 *
 * A config stores a HELPING's id when the product uses that attribute more than
 * once, and the bare ATTRIBUTE id otherwise - see listAttributeChoices for why the
 * unambiguous case keeps its old id rather than being migrated. Both are read here
 * so one lookup serves either, and so every config saved before helpings existed
 * keeps resolving untouched.
 *
 * Every caller takes the FIRST match in the list, which is what makes a value ticked
 * on the variation itself beat one inherited from the parent product: the resolver
 * hands the two over in that order (see resolveFabricForChild). Anything that
 * reorders that list changes which value paints.
 */
function matchesSource(value: ChildSizeValue, id: string): boolean {
  return value.assignmentId === id || value.attributeId === id
}

/**
 * Compose the viewer bundle for a resolved model and a child's selections. Pure and
 * free of the database so the mapping - the fiddly part, per-slot texture + tiling -
 * is unit-testable on its own.
 *
 * The model to draw is the caller's business: it is the variation's own attached
 * model (see resolveFabricForChild), not something this function picks. `model` is
 * that model, or null when the variation has none to draw, and `modelUnits` is its
 * measured bounding-box extent in its own units ALONG THE CONFIG'S SCALE AXIS - its
 * height or its width, whichever the config pins its real-world size by (0 when
 * uncalibrated). Picking the right one of the two is the caller's job, since the
 * caller is what turns a model id into a measurement in the first place.
 *
 * `sizes` is ORDERED: where two of its entries answer to the same config id, the
 * earlier one wins. That is what makes a value ticked on the variation beat the same
 * attribute's product-level value on the parent, so a caller assembling the list from
 * both must put the variation's own first.
 */
export function composeFabricBundle(
  config: FabricConfig,
  model: { id: string; url: string; format: P3dFormat } | null,
  modelUnits: number,
  selected: SelectedOptionValue[],
  sizes: ChildSizeValue[],
  swatchSizeByUrl: Record<string, string> = {},
): FabricBundle | null {
  if (!model) return null

  // The shown model's real overall size along the config's scale axis (cm, per
  // variation) and its extent along that same axis in the model's own units (measured
  // at config time). Together they give cm-per-model-unit, which is what turns a
  // swatch's real size into a true-scale tile repeat. Both are needed; either absent
  // leaves tiling uncalibrated (repeat 1). Which axis it is makes no difference here:
  // a ratio of real to model units is the same number whichever dimension it is taken
  // along, so long as both halves are taken along the SAME one.
  //
  // The measurement itself may be typed by hand, ticked on the variation as an
  // attribute value, or picked as a variation option value - all three say the same
  // thing about the same product, and which one a shop uses is a matter of how it
  // was set up rather than of what it sells.
  const sizeSource = readSizeSource(config.heightAttributeId)
  const sizeLabelForScale =
    sizeSource.kind === 'manual'
      ? config.heightManual
      : sizeSource.kind === 'attribute'
        ? sizes.find((z) => matchesSource(z, sizeSource.id))?.label
        : sizeSource.kind === 'option'
          ? selected.find((s) => s.optionId === sizeSource.id)?.label ?? undefined
          : undefined
  // A file may declare its own real size, and where it does it wins outright. The
  // product-level measurement above describes the PRODUCT; a model tagged to an
  // add-on combination shows the product with something else beside it and is a
  // different size for that reason, while its measured half - `modelUnits` - is taken
  // off that same combined box. Scaling the two against each other is the whole
  // calibration, so the two halves have to be measuring the same object.
  //
  // Absent for nearly every file, which reads exactly as it did before.
  const declaredCm = parseSwatchCm(config.modelSizes?.[modelScaleKey(model.url)] ?? '')
  const realCm = declaredCm ?? (sizeLabelForScale ? parseSwatchCm(sizeLabelForScale) : null)

  // Parts painted from an option whose chosen value has no picture or colour of
  // its own - the "any other colour" choice of a paint option, whose actual colour
  // the shopper types in on the page and which therefore cannot be known here. The
  // page fills these in from the colour it announces (see customColourSlots on
  // FabricBundle); left alone they stay unpainted, exactly as they did before.
  const customColourSlots: NonNullable<FabricBundle['customColourSlots']> = []
  const slots = config.slots
    .map((slot) => {
      // A fixed colour is settled here and goes no further: there is no swatch to
      // fetch, no size to read and nothing to tile, so the part is painted flat and
      // the whole scale derivation below is skipped. A colour that will not parse
      // leaves the part alone rather than painting it some guessed shade.
      const source = readColourSource(slot.colourOptionId)
      if (source.kind === 'manual') {
        const colour = parseHexColour(slot.colourManual)
        if (!colour) return null
        // No swatch and so no words to read: a hand-typed hex describes a colour and
        // nothing about the material wearing it, so the part keeps the file's finish.
        return { materialName: slot.materialName, textureUrl: '', colour, repeat: 1, rotationDeg: 0, gloss: 0, autoScale: null }
      }
      // Either route ends in one swatch: a variation option's selected value, or the
      // value of an attribute set on this variation. Everything past this point
      // (scale, rotation, sheen) is the same for both.
      const attributeValue = source.kind === 'attribute' ? sizes.find((z) => matchesSource(z, source.id)) : undefined
      const optionValue = source.kind === 'option' ? selected.find((s) => s.optionId === source.id) : undefined
      const swatch = (source.kind === 'attribute' ? attributeValue?.swatch : optionValue?.swatch) ?? ''
      // The words the shop put on the value ("Soft Leather - Black"), which is where
      // a material is named on both routes. Read for a finish below, alongside the
      // picture's own filename - see detectGloss.
      const swatchLabel = (source.kind === 'attribute' ? attributeValue?.label : optionValue?.label) ?? ''
      // Both modules store one visual per value in the same column: a media url for
      // a picture swatch, a hex colour for a plain colour one. A picture is a texture
      // and tiles at true scale; a hex is a flat paint, with nothing to tile and no
      // direction to turn, so it settles here exactly as a hand-typed colour does.
      if (!isHttpUrl(swatch)) {
        const colour = parseHexColour(swatch)
        if (!colour) {
          if (source.kind === 'option' && optionValue && !swatch.trim()) {
            customColourSlots.push({ materialName: slot.materialName, optionId: source.id, gloss: detectGloss({ label: swatchLabel }) })
          }
          return null
        }
        // A colour-dot value still carries its material in its NAME, so a leather
        // shown as a plain black dot shines like the leather it is. The dot has no
        // picture to read a filename off, so the label is the whole of the evidence.
        return {
          materialName: slot.materialName,
          textureUrl: '',
          colour,
          repeat: 1,
          rotationDeg: 0,
          gloss: detectGloss({ label: swatchLabel }),
          autoScale: null,
        }
      }
      const textureUrl = swatch
      // The swatch's real size comes from the swatch itself, by either of two roads:
      //
      //  1. The attribute value that supplied the picture carries the size beside it.
      //  2. The part is painted from a VARIATION OPTION, whose value shows the very
      //     same picture as an attribute value elsewhere in the shop - which is the
      //     usual arrangement, since a shop's swatch photographs get used in both
      //     places. `swatchSizeByUrl` maps that picture to its recorded size, so an
      //     option-painted part is scaled by the same fact as an attribute-painted
      //     one. The size describes the PICTURE, so matching on the picture is exactly
      //     as strong as the claim being made.
      //
      // The `sizeAttributeId` fallback last is the older route, kept only so a config
      // saved before swatches had sizes of their own goes on scaling as it did. Nothing
      // writes it any more; a swatch with a size of its own wins over it in every case.
      const sizeLabel =
        attributeValue?.swatchSize?.trim() ||
        swatchSizeByUrl[textureUrl]?.trim() ||
        (slot.sizeAttributeId === MANUAL_SIZE_ID
          ? slot.sizeManual
          : slot.sizeAttributeId
            ? sizes.find((z) => matchesSource(z, slot.sizeAttributeId))?.label ?? ''
            : '')
      const swatchCm = parseSwatchCm(sizeLabel)
      const texelDensity = measuredDensityFor(config, model.url, slot)
      const repeat = tileRepeat({ realCm, modelUnits, texelDensity, swatchCm })
      return {
        materialName: slot.materialName,
        textureUrl,
        colour: null,
        repeat,
        rotationDeg: slot.rotationDeg,
        gloss: detectGloss({ label: swatchLabel, textureUrl }),
        autoScale: autoScaleFor({ realCm, modelUnits, texelDensity, swatchCm }, config.scaleAxis),
      }
    })
    .filter((s): s is NonNullable<typeof s> => s !== null)

  // Signed here as well as in the gallery payload, because this bundle reaches the
  // browser by a second road: the public /fabric/<child> endpoint, which hands out
  // a model url to anyone who asks. Same treatment, same reasoning - the token is
  // stamped on the way out and the stored row keeps the plain url.
  return {
    modelId: model.id, modelUrl: signAssetUrl(model.url), format: model.format, realCm, scaleAxis: config.scaleAxis, slots,
    ...(customColourSlots.length > 0 ? { customColourSlots } : {}),
  }
}

/**
 * The tile repeat for one fabric surface, at true real-world scale.
 *
 * Derivation: the model's real size along the scale axis (`realCm` - its overall
 * height, or its overall width) over its extent along that same axis in the model's
 * own units gives cm-per-model-unit. `texelDensity` (UV units per model-unit, measured
 * from the mesh) times that extent-in-units is how many UV units the surface spans; a
 * swatch covering `swatchCm` of real fabric should tile once per `swatchCm`, so
 *
 *   repeat = realCm / (modelUnits * texelDensity * swatchCm)
 *
 * which is dimensionless. The axis does not appear in the formula at all - only the
 * ratio does - which is exactly why one real dimension is enough and why it may be
 * either one, so long as both halves of the ratio are taken along the same one.
 *
 * Every term must be present and positive; any missing one (an uncalibrated model, a
 * variant with no size value) leaves the fabric at repeat 1 - the colour is still
 * correct, only the scale is neutral until the data is filled in. There is deliberately
 * no default size: the size is a per-variation fact, not something this module invents.
 */
/**
 * The measured extent, in the model's own units, of the file shown at `url`.
 *
 * A measurement belongs to the FILE, so a saved config keys it by the model's url -
 * the same GLB attached to forty variations is forty p3d_models rows and one number.
 *
 * Configs written before v0.1.60 keyed it by row id instead, which tied the whole
 * calibration to rows that do not survive a model being detached and re-attached:
 * re-attaching writes fresh rows, the saved keys point at nothing, and every variation
 * on the product drops to repeat 1 - silently, since the colours all still paint. Such
 * a key is still honoured, translated through the tree for as long as its row is there,
 * so an untouched config goes on scaling until its next save; nothing writes one any
 * more. A key that is neither is a stranded measurement with nothing left to say which
 * file it described, and is ignored.
 *
 * 0 when the file has no measurement, which leaves tiling uncalibrated rather than
 * scaled by a number belonging to some other model.
 */
export function measuredUnitsFor(
  measured: Record<string, number>,
  tree: { id: string; url: string }[],
  url: string,
): number {
  const urlById = new Map(tree.map((m) => [m.id, modelScaleKey(m.url)]))
  // Url keys second, so one wins over a legacy id key resolving to the same file: the
  // two can only disagree when one is out of date, and the url key is the newer.
  const byId = Object.entries(measured).filter(([k]) => urlById.has(k))
  const byUrl = Object.entries(measured).filter(([k]) => !urlById.has(k))
  const units = new Map<string, number>()
  for (const [id, value] of byId) units.set(urlById.get(id)!, value)
  // Every key through modelScaleKey, not only the ones written from here on: v0.1.60
  // saved these straight from the admin panel, where a model's url arrives SIGNED, so
  // the keys already in the database carry an `?t=…` token the storefront's plain url
  // has not got. Normalising on read puts those right where they lie, rather than
  // needing every configured product opened and saved a second time.
  for (const [key, value] of byUrl) units.set(modelScaleKey(key), value)
  return units.get(modelScaleKey(url)) ?? 0
}

/**
 * The texel density to tile this slot's material by ON THIS MODEL: the file's own
 * measurement where there is one, else the single number measured from the face model
 * and shared across the product.
 *
 * The distinction matters because the shared number is only ever right while every
 * model on a product is unwrapped the same way, and a real supplier range is not. Two
 * ways it goes wrong, both of them silent - the finish paints, only its scale is out:
 *
 *  - the FILES change and the config does not. A desk range re-unwrapped to a 45cm
 *    grain target goes on being tiled by the density its pre-unwrap face model had,
 *    so the grain draws about a third small on every width.
 *  - the files DISAGREE. Where some of a range were UV-projected and some were not,
 *    one shared density is a hundredfold out on whichever half it does not describe.
 *
 * Zero is a measurement, not a gap: a material whose meshes carry no UVs measures 0
 * and there is nothing to tile by, which tileRepeat already reads as uncalibrated. So
 * a present-but-zero entry is returned as it stands rather than falling back to a
 * shared number that would tile it by some other mesh's answer.
 *
 * Keyed by url through modelScaleKey, exactly as the heights are, so an admin's signed
 * url and the storefront's plain one land on the same entry.
 */
export function measuredDensityFor(
  config: Pick<FabricConfig, 'modelDensities'>,
  url: string,
  slot: { materialName: string; texelDensity: number },
): number {
  const key = modelScaleKey(url)
  const byModel =
    config.modelDensities[key] ??
    Object.entries(config.modelDensities).find(([k]) => modelScaleKey(k) === key)?.[1]
  const measured = byModel?.[slot.materialName]
  return typeof measured === 'number' && Number.isFinite(measured) && measured >= 0
    ? measured
    : slot.texelDensity
}

/**
 * The terms a viewer needs to measure the tiling for itself, or null when it should
 * not try.
 *
 * Emitted only when the shop's own two facts are BOTH present and it is a measured
 * term that is missing. That split is the whole point: `realCm` and `swatchCm` are
 * things the shop states (a product's height, a swatch's coverage) and no amount of
 * looking at the mesh will reveal them, so their absence still means repeat 1 exactly
 * as before. `modelUnits` and `texelDensity` are facts about the FILE, which the
 * viewer has open in front of it, so their absence need not have meant anything at
 * all - and until now it silently meant an un-scaled weave on that one variation.
 *
 * Null when the config is fully calibrated, so a working product keeps the number the
 * resolver already worked out and this path changes nothing for it.
 */
export function autoScaleFor(
  input: { realCm: number | null; modelUnits: number; texelDensity: number; swatchCm: number | null },
  scaleAxis: 'height' | 'width',
): { realCm: number; scaleAxis: 'height' | 'width'; swatchCm: number } | null {
  const { realCm, modelUnits, texelDensity, swatchCm } = input
  if (!realCm || !swatchCm) return null
  if (modelUnits > 0 && texelDensity > 0) return null
  return { realCm, scaleAxis, swatchCm }
}

export function tileRepeat(input: {
  realCm: number | null
  modelUnits: number
  texelDensity: number
  swatchCm: number | null
}): number {
  const { realCm, modelUnits, texelDensity, swatchCm } = input
  if (!realCm || !swatchCm || modelUnits <= 0 || texelDensity <= 0) return 1
  const repeat = realCm / (modelUnits * texelDensity * swatchCm)
  return Number.isFinite(repeat) && repeat > 0 ? repeat : 1
}

/**
 * Resolve a variant child to its fabric bundle, or null when it cannot be drawn.
 *
 * The model shown is the variation's OWN attached model, falling back to a model on
 * the parent product when the variation has none of its own. Keyed by the child
 * product id because that is what shop's gallery contract hands us (activeProductId)
 * and because the size lives on the child; the parent id comes alongside so the
 * fallback, the attribute-value fallback and the model-height lookup have the whole
 * product tree to read.
 */
export async function resolveFabricForChild(
  childProductId: string,
  parentProductId: string,
  config: FabricConfig,
  // Add-on context: which combination's model to draw ('' or absent = the base
  // model, exactly as before), and any COMPANION option values in play - an
  // accessory's fabric or frame colour, chosen on the same page but belonging
  // to another product entirely. Their option ids match the combined model's
  // extra slots in this product's own fabric config, so composing them in is
  // all it takes for the screens to paint alongside the desk.
  opts?: { context?: string; extraValueIds?: string[] },
): Promise<FabricBundle | null> {
  // Without shop-variations there is no way to know which colours the child
  // carries, so nothing to compose. The plain model is the stage's job, not this
  // resolver's.
  if (!(await hasVariationsTables())) return null

  const selected = await prisma.$queryRaw<SelectedOptionValue[]>`
    SELECT o."id" AS "optionId", ov."id" AS "valueId", ov."swatch", ov."label"
    FROM "svr_variants" v
    JOIN "svr_variant_values" vv ON vv."variant_id" = v."id"
    JOIN "svr_option_values" ov ON ov."id" = vv."option_value_id"
    JOIN "svr_options" o ON o."id" = ov."option_id"
    WHERE v."child_product_id" = ${childProductId}
  `

  // The companion values, straight off their ids. First writer wins per option
  // (the child's own values are already in `selected` and companion options are
  // other products' - a clash would mean the caller sent a value of one of THIS
  // child's options, where the child's own choice must stand).
  const extraIds = (opts?.extraValueIds ?? []).filter(Boolean)
  if (extraIds.length > 0) {
    const extras = await prisma.$queryRaw<SelectedOptionValue[]>`
      SELECT o."id" AS "optionId", ov."id" AS "valueId", ov."swatch", ov."label"
      FROM "svr_option_values" ov
      JOIN "svr_options" o ON o."id" = ov."option_id"
      WHERE ov."id" = ANY(${extraIds}::text[])
    `
    const seen = new Set(selected.map((s) => s.optionId))
    for (const extra of extras) {
      if (!seen.has(extra.optionId)) {
        selected.push(extra)
        seen.add(extra.optionId)
      }
    }
  }

  // The attribute values in force on this variation - the per-slot swatch sizes, the
  // model's overall height and any material picture set as an attribute rather than as
  // a variation option all ride in here (all pat_attributes). Without product-attributes
  // there are none, so tiling stays uncalibrated (repeat 1) and only the colour is
  // applied, which composeFabricBundle handles.
  //
  // Read from the CHILD and from the PARENT, child first, because product-attributes
  // stores an attribute value in one of two places depending on what it describes. A
  // helping marked "use for variations" is ticked per variant child; one that is not is
  // ticked once on the parent and describes the whole product - a leg finish that never
  // changes across the range, or an overall height that is the same on every variation.
  // Reading only the child made every product-level helping invisible here: a part
  // pointed at one was silently dropped from the bundle (no swatch, so no slot) and an
  // overall size pointed at one left the whole product at repeat 1, both while the
  // configurator happily offered the attribute and showed it configured. Deskwell's Oslo
  // back-to-back desks are exactly that shape - a product-level "Leg Finish" that painted
  // nothing on the storefront.
  //
  // Same fallback the model itself already takes a few lines below (the variation's own
  // model, else the parent's), and on the same reasoning: the parent is where a fact true
  // of every variation is recorded.
  //
  // `assignment_id` says which HELPING the value was ticked under, so a product
  // using one attribute twice ("Seat fabric" and "Back fabric" off one Fabric
  // vocabulary) resolves each part from its own value instead of whichever row the
  // database happened to return first. Read only where the companion module is new
  // enough to have the column - on an older one every value comes back unattributed
  // and the config's bare attribute ids still match, which is what they always did.
  //
  // The two optional columns are selected as a typed NULL where the companion module
  // is too old to have them, rather than branching the whole query per combination:
  // one statement, and the shape handed back is the same either way.
  const hasAttributes = await hasAttributeTables()
  const helpings = hasAttributes && (await hasAttributeHelpings())
  const assignmentCol = helpings ? Prisma.sql`pv."assignment_id"` : Prisma.sql`NULL::text`
  const swatchSizeCol = hasAttributes && (await hasSwatchSizes())
    ? Prisma.sql`av."swatch_size"`
    : Prisma.sql`NULL::text`
  // A parent value belonging to a PER-VARIATION helping is not inherited. That flag is
  // product-attributes' own statement that the value is set per variant, so treating a
  // stray parent row as a default for the variations that have none would put a colour
  // on a part the shop deliberately left unset - and would do it invisibly. Only applied
  // where the companion module is new enough to have helpings at all; without them every
  // value is product-level by definition, which is precisely what inheriting them all is.
  const inheritable = helpings
    ? Prisma.sql`
        AND (
          pv."product_id" = ${childProductId}
          OR pv."assignment_id" IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM "pat_product_attributes" ppa
            WHERE ppa."id" = pv."assignment_id" AND ppa."use_for_variations" = true
          )
        )`
    : Prisma.empty
  const sizes: ChildSizeValue[] = !hasAttributes
    ? []
    : await prisma.$queryRaw<ChildSizeValue[]>`
        SELECT a."id" AS "attributeId", ${assignmentCol} AS "assignmentId",
               av."label", av."swatch", ${swatchSizeCol} AS "swatchSize"
        FROM "pat_product_values" pv
        JOIN "pat_attribute_values" av ON av."id" = pv."value_id"
        JOIN "pat_attributes" a ON a."id" = av."attribute_id"
        WHERE pv."product_id" IN (${childProductId}, ${parentProductId})
        ${inheritable}
        ORDER BY (pv."product_id" = ${childProductId}) DESC
      `

  // Every picture swatch that has been given a real-world size, keyed by the picture
  // itself. This is what scales a part painted from a VARIATION OPTION: the option's
  // value and an attribute's value show the same photograph (a shop keeps one set of
  // swatch pictures, and shop-variations' own values are usually filled from them), so
  // the size recorded against the attribute value describes the option's picture just
  // as truly. Without it, a shop whose finishes live in options rather than attributes
  // could set every size correctly and still tile at repeat 1.
  //
  // Site-wide and unfiltered because it is keyed by url, not by product: a lookup table
  // the size of the shop's swatch vocabulary, not of its catalogue. Empty on an install
  // whose product-attributes is older than the column.
  const swatchSizeByUrl: Record<string, string> = {}
  if (hasAttributes && (await hasSwatchSizes())) {
    const sized = await prisma.$queryRaw<{ swatch: string; swatchSize: string }[]>`
      SELECT "swatch", "swatch_size" AS "swatchSize"
      FROM "pat_attribute_values"
      WHERE "swatch" LIKE 'http%' AND "swatch_size" IS NOT NULL AND "swatch_size" <> ''
    `
    // First one wins: the same picture given two different sizes is a contradiction the
    // resolver cannot settle, and picking the later row would only make it non-deterministic.
    for (const row of sized) if (!(row.swatch in swatchSizeByUrl)) swatchSizeByUrl[row.swatch] = row.swatchSize
  }

  // The whole product tree in one read: the model to draw (the child's own, else the
  // parent's) and the map that turns a config's model-height entry into a per-url
  // fact both come from it. Tagged rows included - the context pick below is
  // exactly what they exist for.
  const tree = await getModelsForProductTree(parentProductId, { includeContexts: true })
  // Exact-or-base, per level: the requested context's file for the child, else
  // the child's base model, else the same two for the parent. A combination
  // without its own file shows the plain product - never a nearest guess.
  const context = opts?.context ?? ''
  const modelContext = (m: { context?: string }) => m.context ?? ''
  const pick = (productId: string) =>
    (context ? tree.find((m) => m.productId === productId && modelContext(m) === context) : undefined) ??
    tree.find((m) => m.productId === productId && modelContext(m) === '')
  const shown = pick(childProductId) ?? pick(parentProductId)
  if (!shown) return null

  // The measurement to calibrate against is the one along the config's scale axis:
  // the model's height, or its width. Both are stored on every save, so this is a
  // pick, never a re-measure - and an older config, which has heights only, reads as
  // it always did because it is on the height axis by default.
  const measured = config.scaleAxis === 'width' ? config.modelWidths : config.modelHeights

  const modelUnits = measuredUnitsFor(measured, tree, shown.url)

  return composeFabricBundle(
    config,
    { id: shown.id, url: shown.url, format: shown.format },
    modelUnits,
    selected,
    sizes,
    swatchSizeByUrl,
  )
}

// ---------------------------------------------------------------------------
// Admin data
//
// The material picker in FabricConfigPanel names slots by their glTF material name
// (detected client-side from the model), but the colour and size dropdowns are fed
// from the companion modules' tables through these read-only helpers.
// ---------------------------------------------------------------------------

export type FabricColourOption = { id: string; name: string; values: { id: string; label: string; swatch: string | null }[] }

/** The product's variation options and their values, for the colour dropdowns. */
export async function listColourOptions(productId: string): Promise<FabricColourOption[]> {
  if (!(await hasVariationsTables())) return []
  const rows = await prisma.$queryRaw<
    { optionId: string; name: string; optionPosition: number; valueId: string; label: string; swatch: string | null; valuePosition: number }[]
  >`
    SELECT o."id" AS "optionId", o."name", o."position" AS "optionPosition",
           ov."id" AS "valueId", ov."label", ov."swatch", ov."position" AS "valuePosition"
    FROM "svr_options" o
    JOIN "svr_option_values" ov ON ov."option_id" = o."id"
    WHERE o."product_id" = ${productId}
    ORDER BY o."position" ASC, ov."position" ASC
  `
  const byId = new Map<string, FabricColourOption>()
  for (const row of rows) {
    const existing = byId.get(row.optionId) ?? { id: row.optionId, name: row.name, values: [] }
    existing.values.push({ id: row.valueId, label: row.label, swatch: row.swatch })
    byId.set(row.optionId, existing)
  }
  return [...byId.values()]
}

/**
 * The site's attributes that could paint a material, for the colour dropdowns
 * alongside the product's variation options. Returned in the same shape as an
 * option, with its id already prefixed (see ATTRIBUTE_COLOUR_PREFIX), so the panel
 * and the preloader treat the two sources alike.
 *
 * Only PICTURE SWATCH attributes (control type IMAGE) with at least one value that
 * actually carries a picture are offered. Two filters, not one: an attribute of plain
 * words - a size, a warranty, a material NAME with no picture behind it - has nothing
 * to paint with, and a colour-dot attribute has no swatch size to scale by, so a part
 * pointed at either would silently render wrong or not at all. A fixed colour typed
 * into the slot is the route for a part that is not a real material.
 *
 * Site-wide rather than per-product, because attribute values are assigned to a
 * variation rather than declared on the parent the way options are.
 */
export async function listColourAttributes(productId: string): Promise<FabricColourOption[]> {
  if (!(await hasAttributeTables())) return []
  const rows = await prisma.$queryRaw<
    { attributeId: string; valueId: string; label: string; swatch: string | null }[]
  >`
    SELECT a."id" AS "attributeId", av."id" AS "valueId", av."label", av."swatch"
    FROM "pat_attributes" a
    JOIN "pat_attribute_values" av ON av."attribute_id" = a."id"
    WHERE a."control_type" = 'IMAGE' AND av."swatch" IS NOT NULL AND av."swatch" <> ''
    ORDER BY a."name" ASC, av."position" ASC
  `
  const valuesByAttribute = new Map<string, FabricColourOption['values']>()
  for (const row of rows) {
    const list = valuesByAttribute.get(row.attributeId) ?? []
    list.push({ id: row.valueId, label: row.label, swatch: row.swatch })
    valuesByAttribute.set(row.attributeId, list)
  }
  // One entry per HELPING rather than per attribute, so a product that paints two
  // parts off one finish vocabulary can point each at the helping that carries its
  // own values. The values offered are the attribute's - a helping narrows which
  // block a value was ticked in, not which values exist.
  const choices = await listAttributeChoices(productId)
  return choices
    .filter((choice) => valuesByAttribute.has(choice.attributeId))
    .map((choice) => ({
      id: attributeColourId(choice.id),
      name: choice.name,
      values: valuesByAttribute.get(choice.attributeId) ?? [],
    }))
}

// How far down the accessory chain to look. An add-on can itself carry add-ons - a
// pedestal with a handle set - and a combined model may hold any of them, so the walk
// follows the chain rather than stopping at the products hung directly off this one.
// Capped because the links are a graph, not a tree: a cycle would otherwise walk for
// ever, and nothing sensible sits five accessories deep.
const ADDON_DEPTH = 4

/**
 * The variation options of every ACCESSORY this product can be bought with, for the
 * colour dropdowns alongside its own.
 *
 * A combined model file holds the accessory's materials too, and the shopper picks
 * that accessory's finish on the accessory itself, so a slot painting the pedestal's
 * carcass or its handles has to name an option belonging to another product. Ids are
 * returned raw, exactly as a variation option's own: the storefront resolver already
 * accepts them (they arrive as `extraValueIds` from the add-on box) and the stored
 * form is therefore identical to one written before this existed - hand-written
 * configs keep working and start showing their real name in the panel.
 *
 * Named by their product, since "Finish" on its own says nothing on a page listing
 * three accessories that each have one.
 */
export async function listAddonColourOptions(productId: string): Promise<FabricColourOption[]> {
  if (!(await hasAddonTables()) || !(await hasVariationsTables())) return []
  const rows = await prisma.$queryRaw<
    { optionId: string; name: string; productName: string; valueId: string; label: string; swatch: string | null }[]
  >`
    WITH RECURSIVE "tree" AS (
      SELECT l."addon_product_id" AS "productId", 1 AS "depth"
      FROM "pad_links" l
      WHERE l."product_id" = ${productId} AND l."enabled" = true
      UNION
      SELECT l."addon_product_id", t."depth" + 1
      FROM "pad_links" l
      JOIN "tree" t ON l."product_id" = t."productId"
      WHERE l."enabled" = true AND t."depth" < ${ADDON_DEPTH}
    )
    SELECT o."id" AS "optionId", o."name", p."name" AS "productName",
           ov."id" AS "valueId", ov."label", ov."swatch"
    FROM "tree" t
    JOIN "shp_products" p ON p."id" = t."productId"
    JOIN "svr_options" o ON o."product_id" = t."productId"
    JOIN "svr_option_values" ov ON ov."option_id" = o."id"
    ORDER BY p."name" ASC, o."position" ASC, ov."position" ASC
  `
  const byId = new Map<string, FabricColourOption>()
  for (const row of rows) {
    const existing = byId.get(row.optionId) ?? { id: row.optionId, name: `${row.productName} - ${row.name}`, values: [] }
    existing.values.push({ id: row.valueId, label: row.label, swatch: row.swatch })
    byId.set(row.optionId, existing)
  }
  return [...byId.values()]
}

// One thing the "Overall size from" dropdown can be pointed at. `source` says which
// of the two screens it came off, so the panel can group them and the admin can tell
// a "Size" attribute from a "Size" chooser without guessing.
export type FabricSizeAttribute = { id: string; name: string; slug: string; source: 'attribute' | 'option' }

/**
 * Everything this product's overall size could be read from: its attributes, and the
 * variation options set up on the Variations screen.
 *
 * Both, because a shop records the size a variation comes in wherever its setup put
 * it. A shop running product-attributes ticks it as an attribute value on each
 * variation; a shop that built its variations out of a plain "Size" chooser has the
 * measurement only as that option's value label, and before this the configurator
 * simply could not see it - leaving a perfectly well-described product with no way to
 * pin its scale short of typing one size by hand for the whole range.
 *
 * An option BUILT from an attribute (product-attributes' option-source bridge) is left
 * out where that attribute is already offered: the two are one fact wearing two hats,
 * and offering both would put the same size in the dropdown twice under the same name.
 * The attribute is the one kept, since it is what the values actually hang off.
 */
export async function listSizeAttributes(productId: string): Promise<FabricSizeAttribute[]> {
  const choices = (await hasAttributeTables()) ? await listAttributeChoices(productId) : []
  const attributes: FabricSizeAttribute[] = choices.map((c) => ({
    id: c.id,
    name: c.name,
    slug: c.slug,
    source: 'attribute' as const,
  }))
  if (!(await hasVariationsTables())) return attributes

  const offered = new Set(choices.map((c) => c.attributeId))
  // Selected as typed NULLs where the companion module predates its migration 004,
  // rather than branching the whole statement: one query, one shape back either way.
  const sourced = await hasOptionSources()
  const providerCol = sourced ? Prisma.sql`o."source_provider"` : Prisma.sql`NULL::text`
  const refCol = sourced ? Prisma.sql`o."source_ref"` : Prisma.sql`NULL::text`
  const rows = await prisma.$queryRaw<{ id: string; name: string; sourceProvider: string | null; sourceRef: string | null }[]>`
    SELECT o."id", o."name", ${providerCol} AS "sourceProvider", ${refCol} AS "sourceRef"
    FROM "svr_options" o
    WHERE o."product_id" = ${productId}
      AND EXISTS (SELECT 1 FROM "svr_option_values" ov WHERE ov."option_id" = o."id")
    ORDER BY o."position" ASC, o."name" ASC
  `
  const options: FabricSizeAttribute[] = rows
    .filter((row) => !(row.sourceProvider === 'product-attributes' && row.sourceRef && offered.has(row.sourceRef)))
    .map((row) => ({ id: optionSizeId(row.id), name: row.name, slug: '', source: 'option' as const }))

  return [...attributes, ...options]
}

// One thing a config's "Overall height/width from" / "Colour from" dropdown
// can point at, with the id it is stored under.
type AttributeChoice = { id: string; attributeId: string; name: string; slug: string }

/**
 * What this product's attribute dropdowns offer, one entry per helping.
 *
 * A product may now use the same attribute more than once, each helping under a name
 * of its own, and a variation's value is ticked under one helping in particular. So
 * "Material" appearing twice on the product has to appear twice here too - otherwise
 * the configurator can only say "paint this part from Material" and the resolver is
 * left guessing which of the two it meant.
 *
 * The id a choice is stored under depends on whether there is anything to tell apart:
 *
 *  - Used more than once -> the HELPING's id, which is the only thing that
 *    distinguishes "Top material" from "Frame material".
 *  - Used once (or not declared on this product at all) -> the ATTRIBUTE's id, exactly
 *    as before. There is nothing ambiguous to resolve, and it means every config saved
 *    before helpings existed keeps pointing at the same thing without a migration of
 *    the stored JSON. The name still shows the helping's override where it has one.
 *
 * Attributes with no helping on this product are listed after the product's own, but
 * only where this product actually carries values for them: a shop can tick values on
 * the variations without ever declaring the attribute on the parent, and dropping those
 * would silently blank a working config. An attribute that has nothing to do with this
 * product is NOT offered - a shop's whole vocabulary in one dropdown is noise, and every
 * entry in it resolves to nothing.
 */
async function listAttributeChoices(productId: string): Promise<AttributeChoice[]> {
  const all = await prisma.$queryRaw<{ id: string; name: string; slug: string }[]>`
    SELECT "id", "name", "slug" FROM "pat_attributes" ORDER BY "name" ASC
  `
  const inUse = await attributesWithValuesOnProduct(productId)
  if (!(await hasAttributeHelpings())) {
    return all
      .filter((a) => inUse.has(a.id))
      .map((a) => ({ id: a.id, attributeId: a.id, name: a.name, slug: a.slug }))
  }

  const helpings = await prisma.$queryRaw<
    { assignmentId: string; attributeId: string; name: string; slug: string; helpings: number }[]
  >`
    SELECT ppa."id" AS "assignmentId", a."id" AS "attributeId",
           COALESCE(NULLIF(TRIM(ppa."name_override"), ''), a."name") AS "name",
           a."slug",
           (
             SELECT COUNT(*)::int FROM "pat_product_attributes" other
             WHERE other."product_id" = ppa."product_id" AND other."attribute_id" = ppa."attribute_id"
           ) AS "helpings"
    FROM "pat_product_attributes" ppa
    JOIN "pat_attributes" a ON a."id" = ppa."attribute_id"
    WHERE ppa."product_id" = ${productId}
    ORDER BY ppa."position" ASC, a."name" ASC
  `

  const declared = new Set(helpings.map((h) => h.attributeId))
  return [
    ...helpings.map((h) => ({
      id: h.helpings > 1 ? h.assignmentId : h.attributeId,
      attributeId: h.attributeId,
      name: h.name,
      slug: h.slug,
    })),
    ...all
      .filter((a) => !declared.has(a.id) && inUse.has(a.id))
      .map((a) => ({ id: a.id, attributeId: a.id, name: a.name, slug: a.slug })),
  ]
}

/**
 * The attributes this product has values ticked for, on the parent itself or on any of
 * its variant children. Undeclared attributes are only worth offering when there is
 * something behind them; without this the dropdowns list the shop's entire attribute
 * vocabulary, most of which the product has never heard of.
 *
 * The variant-child half is where the real answer usually lives: per-variation values
 * are ticked on the hidden child products, and a size that changes from one variation
 * to the next is exactly what these dropdowns are for. Skipped when shop-variations is
 * absent, since then there are no children to look at.
 */
async function attributesWithValuesOnProduct(productId: string): Promise<Set<string>> {
  const rows = (await hasVariationsTables())
    ? await prisma.$queryRaw<{ attributeId: string }[]>`
        SELECT DISTINCT av."attribute_id" AS "attributeId"
        FROM "pat_product_values" pv
        JOIN "pat_attribute_values" av ON av."id" = pv."value_id"
        WHERE pv."product_id" = ${productId}
           OR pv."product_id" IN (
             SELECT v."child_product_id" FROM "svr_variants" v WHERE v."product_id" = ${productId}
           )
      `
    : await prisma.$queryRaw<{ attributeId: string }[]>`
        SELECT DISTINCT av."attribute_id" AS "attributeId"
        FROM "pat_product_values" pv
        JOIN "pat_attribute_values" av ON av."id" = pv."value_id"
        WHERE pv."product_id" = ${productId}
      `
  return new Set(rows.map((r) => r.attributeId))
}
