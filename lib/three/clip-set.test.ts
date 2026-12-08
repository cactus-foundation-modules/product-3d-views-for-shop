import { describe, it, expect } from 'vitest'
import { AnimationClip, AnimationMixer, Group, LoopOnce, Mesh, Object3D, VectorKeyframeTrack } from 'three'
import { clipForHit, createClipSet, describeClips, hasClickTargets, reachablePoses, type ClipSet } from '@/modules/product-3d-views-for-shop/lib/three/clip-set'

// Against a real three mixer, for the same reason as animation-toggle.test.ts: what
// can go wrong is three's own behaviour (clamping, reversing, one shared mixer tick),
// and a fake would agree with whatever we believed on the day.

const DURATION = 0.7
const TRAVEL = 0.4

type Cabinet = { root: Object3D; drawers: Object3D[]; handles: Object3D[]; clips: AnimationClip[] }

/** A cabinet laid out the way the click-to-open file contract describes. */
function cabinet(count: number, group: string | null = 'drawers'): Cabinet {
  const root = new Group()
  const drawers: Object3D[] = []
  const handles: Object3D[] = []
  const clips: AnimationClip[] = []
  for (let n = 1; n <= count; n++) {
    const drawer = new Object3D()
    drawer.name = `Drawer${n}`
    drawer.userData = { p3dDrawer: n }
    const handle = new Object3D()
    handle.name = `Drawer${n}Handle`
    handle.userData = group ? { p3dClip: `Drawer${n}Open`, p3dGroup: group } : { p3dClip: `Drawer${n}Open` }
    // The geometry hangs on an unnamed child, as meshopt quantisation can leave it.
    handle.add(new Mesh())
    drawer.add(handle)
    root.add(drawer)
    drawers.push(drawer)
    handles.push(handle)
    clips.push(new AnimationClip(`Drawer${n}Open`, DURATION, [
      new VectorKeyframeTrack(`Drawer${n}.position`, [0, DURATION], [0, 0, 0, 0, 0, TRAVEL]),
    ]))
  }
  return { root, drawers, handles, clips }
}

function setFor(c: Cabinet): ClipSet {
  return createClipSet({ mixer: new AnimationMixer(c.root), root: c.root, clips: c.clips, loopOnce: LoopOnce })
}

function runToRest(set: ClipSet, frames = 300): number {
  let ticked = 0
  while (ticked < frames && set.update(1 / 60)) ticked++
  return ticked
}

const z = (o: Object3D): number => o.position.z

describe('reading the click-to-open markers', () => {
  it('finds the clip from a hit on an unnamed child of the handle', () => {
    const c = cabinet(3)
    expect(clipForHit(c.handles[1]!.children[0]!, c.root)).toBe('Drawer2Open')
    expect(clipForHit(c.drawers[0]!, c.root)).toBeNull()
    expect(clipForHit(null, c.root)).toBeNull()
  })

  it('stops at the model root rather than reading markers above it', () => {
    const c = cabinet(1)
    const outside = new Group()
    outside.userData = { p3dClip: 'NotOurs' }
    outside.add(c.root)
    expect(clipForHit(c.drawers[0]!, c.root)).toBeNull()
  })

  it('knows a marked file from an unmarked one', () => {
    expect(hasClickTargets(cabinet(2).root)).toBe(true)
    const plain = new Group()
    plain.add(new Object3D())
    expect(hasClickTargets(plain)).toBe(false)
  })

  it('reports each clip’s group, target and drawer number', () => {
    const c = cabinet(3)
    const d = describeClips(c.root, c.clips)
    expect(d.drawerCount).toBe(3)
    expect(d.clips).toEqual([
      { name: 'Drawer1Open', group: 'drawers', clickable: true, drawer: 1, needs: null, support: false, staged: false },
      { name: 'Drawer2Open', group: 'drawers', clickable: true, drawer: 2, needs: null, support: false, staged: false },
      { name: 'Drawer3Open', group: 'drawers', clickable: true, drawer: 3, needs: null, support: false, staged: false },
    ])
  })
})

describe('the click-to-open clip set', () => {
  it('sits still until pressed', () => {
    const c = cabinet(2)
    const set = setFor(c)
    expect(set.update(1 / 60)).toBe(false)
    expect(c.drawers.map(z)).toEqual([0, 0])
  })

  it('opens only the pressed drawer, and holds it there', () => {
    const c = cabinet(3)
    const set = setFor(c)
    expect(set.press('Drawer2Open', false)).toBe(true)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBe(0)
    expect(z(c.drawers[1]!)).toBeCloseTo(TRAVEL, 5)
    expect(z(c.drawers[2]!)).toBe(0)
    expect(set.update(1 / 60)).toBe(false)
  })

  it('moves at the authored speed with several clips on one mixer', () => {
    // One mixer tick per frame, not one per clip: per-clip ticks would finish a
    // 0.7s drawer in a fraction of that.
    const c = cabinet(4)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    const frames = runToRest(set)
    expect(frames).toBeGreaterThanOrEqual(Math.floor(DURATION * 60) - 1)
    expect(frames).toBeLessThanOrEqual(Math.ceil(DURATION * 60) + 1)
  })

  it('closes the open drawer first, then opens the next one - never both at once', () => {
    const c = cabinet(3)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    set.press('Drawer3Open', false)
    expect(set.isOpen('Drawer1Open')).toBe(false)
    expect(set.isOpen('Drawer3Open')).toBe(true)
    // Closing drawer travels; the waiting one has not moved.
    for (let i = 0; i < 10; i++) {
      set.update(1 / 60)
      expect(z(c.drawers[2]!)).toBe(0)
    }
    expect(z(c.drawers[0]!)).toBeGreaterThan(0)
    expect(z(c.drawers[0]!)).toBeLessThan(TRAVEL)
    let overlap = false
    for (let i = 0; i < 300 && set.update(1 / 60); i++) {
      if (z(c.drawers[0]!) > 1e-6 && z(c.drawers[2]!) > 1e-6) overlap = true
    }
    expect(overlap).toBe(false)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[2]!)).toBeCloseTo(TRAVEL, 5)
  })

  it('keeps the render loop ticking while a drawer is queued', () => {
    const c = cabinet(2)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    set.press('Drawer2Open', false)
    expect(set.update(1 / 60)).toBe(true)
  })

  it('opens at once when nothing in the group is open', () => {
    const c = cabinet(2)
    const set = setFor(c)
    set.press('Drawer2Open', false)
    set.update(1 / 60)
    expect(z(c.drawers[1]!)).toBeGreaterThan(0)
  })

  it('replaces the pending drawer when a different one is pressed', () => {
    const c = cabinet(3)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    set.press('Drawer2Open', false)
    set.press('Drawer3Open', false)
    expect(set.isOpen('Drawer2Open')).toBe(false)
    expect(set.isOpen('Drawer3Open')).toBe(true)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[2]!)).toBeCloseTo(TRAVEL, 5)
  })

  it('cancels the pending drawer when it is pressed again', () => {
    const c = cabinet(2)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    set.press('Drawer2Open', false)
    expect(set.press('Drawer2Open', false)).toBe(false)
    expect(set.isOpen('Drawer2Open')).toBe(false)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(0, 5)
    expect(set.update(1 / 60)).toBe(false)
  })

  it('re-opens the drawer still closing from where it stands, and drops the pending one', () => {
    const c = cabinet(2)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    set.press('Drawer2Open', false)
    for (let i = 0; i < 10; i++) set.update(1 / 60)
    const mid = z(c.drawers[0]!)
    expect(set.press('Drawer1Open', false)).toBe(true)
    expect(set.isOpen('Drawer2Open')).toBe(false)
    set.update(1 / 60)
    expect(z(c.drawers[0]!)).toBeGreaterThan(mid)
    expect(z(c.drawers[0]!)).toBeLessThan(mid + TRAVEL / 10)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(TRAVEL, 5)
    expect(z(c.drawers[1]!)).toBe(0)
  })

  it('closes the open drawer when it is pressed again', () => {
    const c = cabinet(2)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    expect(set.press('Drawer1Open', false)).toBe(false)
    runToRest(set)
    expect(c.drawers.map(z).map((v) => Math.abs(v) < 1e-6)).toEqual([true, true])
  })

  it('survives mashing: reverses from where it stands, never jumps', () => {
    const c = cabinet(2)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    for (let i = 0; i < 10; i++) set.update(1 / 60)
    const mid = z(c.drawers[0]!)
    set.press('Drawer1Open', false)
    set.update(1 / 60)
    expect(z(c.drawers[0]!)).toBeLessThan(mid)
    expect(z(c.drawers[0]!)).toBeGreaterThan(mid - TRAVEL / 10)
    set.press('Drawer2Open', false)
    expect(set.isOpen('Drawer2Open')).toBe(true)
    set.press('Drawer1Open', false)
    expect(set.isOpen('Drawer2Open')).toBe(false)
    expect(set.isOpen('Drawer1Open')).toBe(true)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(TRAVEL, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(0, 5)
  })

  it('lets ungrouped targets open independently', () => {
    const c = cabinet(2, null)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    set.press('Drawer2Open', false)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(TRAVEL, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(TRAVEL, 5)
  })

  it('jumps straight to the end poses under reduced motion, auto-close included', () => {
    const c = cabinet(3)
    const set = setFor(c)
    set.press('Drawer1Open', true)
    expect(z(c.drawers[0]!)).toBeCloseTo(TRAVEL, 5)
    expect(set.update(1 / 60)).toBe(false)
    set.press('Drawer2Open', true)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(TRAVEL, 5)
    expect(set.update(1 / 60)).toBe(false)
  })

  it('skips the wait under reduced motion even with a drawer queued', () => {
    const c = cabinet(3)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    set.press('Drawer2Open', false)
    set.press('Drawer3Open', true)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[1]!)).toBe(0)
    expect(z(c.drawers[2]!)).toBeCloseTo(TRAVEL, 5)
    expect(set.isOpen('Drawer2Open')).toBe(false)
    expect(set.update(1 / 60)).toBe(false)
  })

  it('samples one-open poses and puts everything back as it was', () => {
    const c = cabinet(3)
    const set = setFor(c)
    set.press('Drawer3Open', true)
    const seen = set.sampleOpenPose('Drawer1Open', () => c.drawers.map(z))
    expect(seen[0]).toBeCloseTo(TRAVEL, 5)
    expect(seen[1]).toBeCloseTo(0, 5)
    expect(seen[2]).toBeCloseTo(0, 5)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[2]!)).toBeCloseTo(TRAVEL, 5)
    expect(set.isOpen('Drawer3Open')).toBe(true)
    expect(set.update(1 / 60)).toBe(false)
  })

  it('restores a queued drawer and leaves no extra opens behind after sampling', () => {
    const c = cabinet(3)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    runToRest(set)
    set.press('Drawer2Open', false)
    for (let i = 0; i < 5; i++) set.update(1 / 60)
    const before = c.drawers.map(z)
    set.sampleOpenPose('Drawer3Open', () => c.drawers.map(z))
    expect(c.drawers.map(z)).toEqual(before)
    expect(set.isOpen('Drawer2Open')).toBe(true)
    expect(set.isOpen('Drawer3Open')).toBe(false)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(TRAVEL, 5)
    expect(z(c.drawers[2]!)).toBe(0)
  })

  it('lets ungrouped parts (a pair of doors) stand open together, and samples them together', () => {
    const c = cabinet(2, null)
    const set = setFor(c)
    set.press('Drawer1Open', false)
    set.press('Drawer2Open', false)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(TRAVEL, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(TRAVEL, 5)
    set.press('Drawer1Open', false)
    runToRest(set)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(TRAVEL, 5)

    const seen = set.sampleOpenPose(['Drawer1Open', 'Drawer2Open'], () => c.drawers.map(z))
    expect(seen[0]).toBeCloseTo(TRAVEL, 5)
    expect(seen[1]).toBeCloseTo(TRAVEL, 5)
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
    expect(z(c.drawers[1]!)).toBeCloseTo(TRAVEL, 5)
  })

  it('restores the pose even when the measurement throws', () => {
    const c = cabinet(2)
    const set = setFor(c)
    expect(() => set.sampleOpenPose('Drawer1Open', () => { throw new Error('boom') })).toThrow('boom')
    expect(z(c.drawers[0]!)).toBeCloseTo(0, 5)
  })

  it('moves every node a clip drives, and names the drawer whatever the track order', () => {
    // A drawer and its runner rails, which travel half as far, in ONE clip - with the
    // runner's track listed first, so nothing can lean on the drawer coming first.
    const root = new Group()
    const pair = (n: number): { drawer: Object3D; runner: Object3D; clip: AnimationClip } => {
      const drawer = new Object3D()
      drawer.name = `Drawer${n}`
      drawer.userData = { p3dDrawer: n }
      const handle = new Object3D()
      handle.userData = { p3dClip: `Drawer${n}Open`, p3dGroup: 'drawers' }
      drawer.add(handle)
      const runner = new Object3D()
      runner.name = `Drawer${n}Runner`
      root.add(drawer, runner)
      const clip = new AnimationClip(`Drawer${n}Open`, DURATION, [
        new VectorKeyframeTrack(`${runner.name}.position`, [0, DURATION], [0, 0, 0, 0, 0, TRAVEL / 2]),
        new VectorKeyframeTrack(`${drawer.name}.position`, [0, DURATION], [0, 0, 0, 0, 0, TRAVEL]),
      ])
      return { drawer, runner, clip }
    }
    const a = pair(1)
    const b = pair(2)
    const clips = [a.clip, b.clip]
    expect(describeClips(root, clips).clips.map((c) => c.drawer)).toEqual([1, 2])
    const set = createClipSet({ mixer: new AnimationMixer(root), root, clips, loopOnce: LoopOnce })
    set.press('Drawer1Open', false)
    runToRest(set)
    expect(z(a.drawer)).toBeCloseTo(TRAVEL, 5)
    expect(z(a.runner)).toBeCloseTo(TRAVEL / 2, 5)
    // Opening the other sends this drawer AND its runner home first.
    set.press('Drawer2Open', false)
    runToRest(set)
    expect(z(a.drawer)).toBeCloseTo(0, 5)
    expect(z(a.runner)).toBeCloseTo(0, 5)
    expect(z(b.drawer)).toBeCloseTo(TRAVEL, 5)
    expect(z(b.runner)).toBeCloseTo(TRAVEL / 2, 5)
  })

  it('ignores a clip it does not know', () => {
    const set = setFor(cabinet(1))
    expect(set.press('Nope', false)).toBe(false)
    expect(set.isOpen('Nope')).toBe(false)
  })
})

describe('the widest poses a shopper can reach', () => {
  const clip = (name: string, group: string | null) => ({ name, group, clickable: true, drawer: null, needs: null, support: false, staged: false })

  it('holds every ungrouped clip open together: both doors', () => {
    expect(reachablePoses([clip('LeftDoorOpen', null), clip('RightDoorOpen', null)])).toEqual([['LeftDoorOpen', 'RightDoorOpen']])
  })

  it('holds one clip per group: a cabinet has one drawer out, not all of them', () => {
    const drawers = [clip('Drawer1Open', 'drawers'), clip('Drawer2Open', 'drawers'), clip('Drawer3Open', 'drawers')]
    expect(reachablePoses(drawers)).toEqual([['Drawer1Open'], ['Drawer2Open'], ['Drawer3Open']])
  })

  it('combines the two: ungrouped doors stay open under each drawer pose', () => {
    const poses = reachablePoses([clip('LeftDoorOpen', null), clip('Drawer1Open', 'd'), clip('Drawer2Open', 'd')])
    expect(poses).toEqual([['LeftDoorOpen', 'Drawer1Open'], ['LeftDoorOpen', 'Drawer2Open']])
  })

  it('has nothing to measure for a file with no clips', () => {
    expect(reachablePoses([])).toEqual([])
  })
})

describe('parts that need another clip played first', () => {
  const FLIP = 1.0
  const FOLD = 0.6

  /** A folding table: a turn-over step with no target, and two legs that need it. */
  function table(): { root: Object3D; body: Object3D; legs: Object3D[]; clips: AnimationClip[] } {
    const root = new Group()
    const body = new Object3D()
    body.name = 'Body'
    root.add(body)
    const legs: Object3D[] = []
    const clips: AnimationClip[] = [new AnimationClip('TableFlip', FLIP, [new VectorKeyframeTrack('Body.position', [0, FLIP], [0, 0, 0, 0, 1, 0])])]
    for (const side of ['Left', 'Right']) {
      const leg = new Object3D()
      leg.name = `${side}Leg`
      leg.userData = { p3dClip: `${side}LegFold`, p3dNeeds: 'TableFlip' }
      leg.add(new Mesh())
      body.add(leg)
      legs.push(leg)
      clips.push(new AnimationClip(`${side}LegFold`, FOLD, [new VectorKeyframeTrack(`${side}Leg.position`, [0, FOLD], [0, 0, 0, 1, 0, 0])]))
    }
    return { root, body, legs, clips }
  }
  const setOf = (t: ReturnType<typeof table>): ClipSet =>
    createClipSet({ mixer: new AnimationMixer(t.root), root: t.root, clips: t.clips, loopOnce: LoopOnce })
  const step = (set: ClipSet, seconds: number): void => { for (let i = 0; i < Math.round(seconds * 60); i++) set.update(1 / 60) }

  it('marks the needed clip as a support and the legs as needing it', () => {
    const t = table()
    const d = describeClips(t.root, t.clips)
    expect(d.clips.find((c) => c.name === 'TableFlip')).toMatchObject({ clickable: false, support: true, needs: null })
    expect(d.clips.find((c) => c.name === 'LeftLegFold')).toMatchObject({ clickable: true, support: false, needs: 'TableFlip' })
  })

  it('ignores a p3dNeeds naming no clip, or the clip itself', () => {
    const t = table()
    t.legs[0]!.userData = { p3dClip: 'LeftLegFold', p3dNeeds: 'Nope' }
    t.legs[1]!.userData = { p3dClip: 'RightLegFold', p3dNeeds: 'RightLegFold' }
    const d = describeClips(t.root, t.clips)
    expect(d.clips.every((c) => c.needs === null && !c.support)).toBe(true)
  })

  it('turns the table over first, and only then folds the leg', () => {
    const t = table()
    const set = setOf(t)
    expect(set.press('LeftLegFold', false)).toBe(true)
    expect(set.isOpen('LeftLegFold')).toBe(true)
    step(set, FLIP / 2)
    expect(t.body.position.y).toBeGreaterThan(0.2)
    expect(t.legs[0]!.position.x).toBe(0)
    runToRest(set)
    expect(t.body.position.y).toBeCloseTo(1)
    expect(t.legs[0]!.position.x).toBeCloseTo(1)
    expect(t.legs[1]!.position.x).toBe(0)
  })

  it('folds the second leg straight away, the table being over already', () => {
    const t = table()
    const set = setOf(t)
    set.press('LeftLegFold', false)
    runToRest(set)
    set.press('RightLegFold', false)
    step(set, FOLD / 2)
    expect(t.legs[1]!.position.x).toBeGreaterThan(0.2)
    runToRest(set)
    expect(t.legs[1]!.position.x).toBeCloseTo(1)
    expect(t.body.position.y).toBeCloseTo(1)
  })

  it('rights the table only once every leg is unfolded', () => {
    const t = table()
    const set = setOf(t)
    set.press('LeftLegFold', false)
    runToRest(set)
    set.press('RightLegFold', false)
    runToRest(set)
    set.press('LeftLegFold', false)
    runToRest(set)
    expect(t.legs[0]!.position.x).toBeCloseTo(0)
    expect(t.body.position.y).toBeCloseTo(1)
    set.press('RightLegFold', false)
    runToRest(set)
    expect(t.legs[1]!.position.x).toBeCloseTo(0)
    expect(t.body.position.y).toBeCloseTo(0)
  })

  it('sends the table back if the leg is pressed again before it ever started', () => {
    const t = table()
    const set = setOf(t)
    set.press('LeftLegFold', false)
    step(set, FLIP / 3)
    expect(set.press('LeftLegFold', false)).toBe(false)
    expect(set.isOpen('LeftLegFold')).toBe(false)
    runToRest(set)
    expect(t.body.position.y).toBeCloseTo(0)
    expect(t.legs[0]!.position.x).toBe(0)
  })

  it('jumps straight to the end poses under reduced motion, both ways', () => {
    const t = table()
    const set = setOf(t)
    set.press('LeftLegFold', true)
    expect(t.body.position.y).toBeCloseTo(1)
    expect(t.legs[0]!.position.x).toBeCloseTo(1)
    set.press('LeftLegFold', true)
    expect(t.legs[0]!.position.x).toBeCloseTo(0)
    expect(t.body.position.y).toBeCloseTo(0)
  })

  describe('shared out between the legs (p3dStaged)', () => {
    const staged = (): ReturnType<typeof table> => {
      const t = table()
      for (const leg of t.legs) leg.userData = { ...leg.userData, p3dStaged: true }
      return t
    }

    it('marks the legs as staged', () => {
      const d = describeClips(staged().root, staged().clips)
      expect(d.clips.find((c) => c.name === 'LeftLegFold')).toMatchObject({ staged: true, needs: 'TableFlip' })
      expect(d.clips.find((c) => c.name === 'TableFlip')).toMatchObject({ staged: false, support: true })
    })

    it('ignores p3dStaged on a part that needs nothing', () => {
      const t = table()
      t.legs[0]!.userData = { p3dClip: 'LeftLegFold', p3dStaged: true }
      expect(describeClips(t.root, t.clips).clips.find((c) => c.name === 'LeftLegFold')!.staged).toBe(false)
    })

    it('tips the table half-way for the first leg, then folds that leg', () => {
      const t = staged()
      const set = setOf(t)
      set.press('RightLegFold', false)
      step(set, FLIP / 4)
      expect(t.legs[1]!.position.x).toBe(0)
      runToRest(set)
      expect(t.body.position.y).toBeCloseTo(0.5, 5)
      expect(t.legs[1]!.position.x).toBeCloseTo(1)
      expect(t.legs[0]!.position.x).toBe(0)
      expect(set.isOpen('TableFlip')).toBe(true)
    })

    it('turns it right over for the second leg, and only then folds it', () => {
      const t = staged()
      const set = setOf(t)
      set.press('LeftLegFold', false)
      runToRest(set)
      set.press('RightLegFold', false)
      step(set, FLIP / 4)
      expect(t.body.position.y).toBeGreaterThan(0.55)
      expect(t.legs[1]!.position.x).toBe(0)
      runToRest(set)
      expect(t.body.position.y).toBeCloseTo(1)
      expect(t.legs[0]!.position.x).toBeCloseTo(1)
      expect(t.legs[1]!.position.x).toBeCloseTo(1)
    })

    it('unfolds a leg first, then falls back a share, each way down', () => {
      const t = staged()
      const set = setOf(t)
      set.press('LeftLegFold', false)
      runToRest(set)
      set.press('RightLegFold', false)
      runToRest(set)
      set.press('LeftLegFold', false)
      step(set, FOLD / 2)
      expect(t.body.position.y).toBeCloseTo(1)
      runToRest(set)
      expect(t.legs[0]!.position.x).toBeCloseTo(0)
      expect(t.body.position.y).toBeCloseTo(0.5, 5)
      set.press('RightLegFold', false)
      runToRest(set)
      expect(t.legs[1]!.position.x).toBeCloseTo(0)
      expect(t.body.position.y).toBeCloseTo(0)
      expect(set.isOpen('TableFlip')).toBe(false)
    })

    it('stops at the right share under reduced motion', () => {
      const t = staged()
      const set = setOf(t)
      set.press('LeftLegFold', true)
      expect(t.body.position.y).toBeCloseTo(0.5, 5)
      set.press('RightLegFold', true)
      expect(t.body.position.y).toBeCloseTo(1)
      set.press('RightLegFold', true)
      expect(t.body.position.y).toBeCloseTo(0.5, 5)
      expect(t.legs[0]!.position.x).toBeCloseTo(1)
    })
  })
})
