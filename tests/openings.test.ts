import assert from 'node:assert/strict'
import test from 'node:test'
import { Group, Quaternion, Vector3 } from 'three'
import { createOpeningController, type OpeningSpec } from '../src/scene/openings.ts'

function fixture(initial = 0) {
  const root = new Group(), cupboard = new Group(), pivot = new Group(), handle = new Group(), drawer = new Group()
  cupboard.position.set(2, .8, -1)
  cupboard.rotation.y = .7
  cupboard.userData = { entityId: 'wardrobe', roomId: 'hall' }
  pivot.userData.opening = {
    id: 'left', label: 'Левая створка', kind: 'rotation', axis: 'y', amount: -Math.PI / 2, initial,
  } satisfies OpeningSpec
  drawer.userData.opening = {
    id: 'drawer', label: 'Ящик', kind: 'translation', axis: 'z', amount: .4,
  } satisfies OpeningSpec
  pivot.position.set(-.45, 0, .12)
  pivot.rotation.y = initial * -Math.PI / 2
  handle.position.set(.8, .5, .025)
  drawer.position.set(0, .15, .25)
  drawer.rotation.x = .2
  root.add(cupboard)
  cupboard.add(pivot, drawer)
  pivot.add(handle)
  root.updateMatrixWorld(true)
  return { root, cupboard, pivot, handle, drawer }
}

test('staged hinges start open and close from their true pivot, even under a rotated parent', () => {
  const { root, handle, cupboard, pivot } = fixture(1)
  const authored = pivot.quaternion.toArray()
  const ui = createOpeningController(root)
  assert.equal(ui.fromObject(handle), ui.get('left'))
  assert.equal(ui.fromObject(cupboard), undefined)
  assert.equal(ui.get('left')?.open, true)
  assert.deepEqual(ui.snapshot(), {})
  assert.equal(ui.advance(1), false)
  assert.equal(ui.toggle('left'), false)
  assert.equal(ui.get('left')?.entityId, 'wardrobe')
  ui.advance(1)
  assert(pivot.quaternion.angleTo(new Quaternion()) < 1e-8)
  const closedHandle = handle.position.clone().add(pivot.position).applyMatrix4(cupboard.matrixWorld)
  assert(handle.getWorldPosition(new Vector3()).distanceTo(closedHandle) < 1e-12)
  assert.deepEqual(ui.snapshot(), { left: 0 })
  for (let n = 0; n < 40; n++) {
    ui.set('left', true, true)
    assert.deepEqual(pivot.quaternion.toArray(), authored)
    ui.set('left', false, true)
  }
})

test('independent drawers travel on their own axes and mid-travel photo poses restore exactly', () => {
  const { root, drawer, pivot } = fixture()
  const ui = createOpeningController(root)
  const authored = drawer.position.clone(), rotation = drawer.quaternion.clone()
  ui.toggle('drawer')
  ui.advance(.12)
  const shot = ui.snapshot()
  assert(shot.drawer > 0 && shot.drawer < 1)
  const expected = authored.clone().addScaledVector(new Vector3(0, 0, 1).applyQuaternion(rotation), .4 * shot.drawer)
  assert(expected.distanceTo(drawer.position) < 1e-12)
  assert(pivot.quaternion.equals(new Quaternion()))
  ui.toggle('drawer')
  assert.deepEqual(ui.snapshot(), shot)
  ui.advance(.04)
  assert(ui.snapshot().drawer < shot.drawer)
  ui.restore(shot)
  assert.deepEqual(ui.snapshot(), shot)
  assert(drawer.position.distanceTo(expected) < 1e-12)
  assert.equal(ui.moving, false)
  assert.throws(() => ui.restore({ drawer: 0, missing: 0 }), /Unknown opening/)
  assert.throws(() => ui.restore({ drawer: Number.NaN }), /progress/)
  assert.deepEqual(ui.snapshot(), shot)
  ui.restore({})
  assert(drawer.position.equals(authored))
  assert.deepEqual(ui.snapshot(), {})
})

test('swept poses reject a blocked intermediate step, refresh the safe pose and reverse the target', () => {
  const { root, pivot } = fixture()
  const ui = createOpeningController(root)
  const samples: number[] = []
  ui.toggle('left')
  ui.advance(1, id => {
    assert.equal(id, 'left')
    const fraction = -pivot.rotation.y / (Math.PI / 2)
    samples.push(fraction)
    return fraction < .3 || fraction > .6
  })
  assert(samples.length > 5)
  assert(samples.at(-2)! >= .3)
  assert(samples.at(-1)! < .3)
  assert.equal(ui.get('left')?.open, false)
  assert.equal(ui.overrides().left, false)
  assert.equal(ui.moving, true)
  ui.advance(1, () => true)
  assert.deepEqual(ui.snapshot(), {})
  assert.equal(ui.moving, false)
})

test('explicit choices survive rebuilding into a different built-in pose', () => {
  const inside = createOpeningController(fixture(1).root)
  inside.toggle('left')
  inside.set('drawer', true, true)
  const choices = inside.overrides()
  const rebuilt = createOpeningController(fixture(0).root, choices)
  assert.equal(rebuilt.get('left')?.open, false)
  assert.equal(rebuilt.get('drawer')?.open, true)
  assert.deepEqual(rebuilt.overrides(), choices)
  assert.equal(rebuilt.moving, false)
  assert.equal(rebuilt.toggle('static part'), undefined)
})
