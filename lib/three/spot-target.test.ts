import { describe, expect, it } from 'vitest'
import { Group, SpotLight, Vector3 } from 'three'
import { reattachSpotTarget } from '@/modules/product-3d-views-for-shop/lib/three/load-model'

// How GLTFLoader builds a file's spotlight: target parked as the light's child at (0, 0, -1).
function fileSpot(): Group {
  const root = new Group()
  const spot = new SpotLight()
  spot.position.set(0, 2, 0)
  spot.rotation.x = -Math.PI / 2 // -Z turned to -Y: shining down
  spot.target.position.set(0, 0, -1)
  spot.add(spot.target)
  root.add(spot)
  return root
}

const aim = (root: Group): Vector3 => {
  root.updateMatrixWorld(true)
  let s: SpotLight | undefined
  root.traverse((o) => { if ((o as SpotLight).isSpotLight) s = o as SpotLight })
  const from = new Vector3().setFromMatrixPosition(s!.matrixWorld)
  const to = new Vector3().setFromMatrixPosition(s!.target.matrixWorld)
  return to.sub(from).normalize()
}

describe('reattachSpotTarget', () => {
  it('a cloned spotlight keeps shining down once the clone is moved and scaled', () => {
    const master = fileSpot()
    master.updateMatrixWorld(true)
    const copy = master.clone(true)
    copy.traverse(reattachSpotTarget)
    copy.scale.setScalar(0.1)
    copy.position.set(0, -5, 0)
    expect(aim(copy).y).toBeCloseTo(-1, 5)
  })

  it('leaves a light whose target is already in the graph alone', () => {
    const root = fileSpot()
    let spot: SpotLight | undefined
    root.traverse((o) => { if ((o as SpotLight).isSpotLight) spot = o as SpotLight })
    const before = spot!.children.length
    root.traverse(reattachSpotTarget)
    expect(spot!.children.length).toBe(before)
  })
})
