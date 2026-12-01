import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createPresetRenderer } from '../scripts/preset-render.mjs'
import { prepareWalkthroughApartment } from '../src/scene/walking-space.ts'
import { buildCanonical, geometryManifest } from '../src/scene/canonical.ts'
import { resolveLighting } from '../src/scene/lighting.ts'
import type { Apartment } from '../src/domain/schema.ts'

test('capture reuses the compiled GLB across exact walking cameras and independent light switches', async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), 'home-compiled-still-'))
  try {
    const model: Apartment = prepareWalkthroughApartment(JSON.parse(await readFile(new URL('../src/data/apartment.json', import.meta.url), 'utf8')))
    const room = model.rooms.find(candidate => candidate.interiorCamera)
    assert.ok(room?.interiorCamera)
    const authoringCamera = room.interiorCamera
    const camera = { type: 'perspective', position: authoringCamera.position.map(mm => mm / 1000),
      target: authoringCamera.target.map(mm => mm / 1000), up: [0, 1, 0], near: .02, far: 200, verticalSpan: 5, fov: 57 }
    const capture = { recipeId: 'compiled-123', studyId: 'current', colorId: 'current', room: room.id,
      camera, lighting: 'clean' as const, controls: { windows: true, sources: {} } }
    const readModel = (study: string, color: string, inside: boolean, recipe: string) => {
      assert.deepEqual([study, color, inside], ['current', 'current', true])
      if (recipe !== capture.recipeId) throw new Error('Stale preset')
      return model
    }
    let sceneReads = 0
    const render = createPresetRenderer(readModel, async (...args: Parameters<typeof readModel>) => {
      const model = readModel(...args), root = await buildCanonical(model)
      sceneReads++
      return { model, root, bounds: geometryManifest(root) }
    })
    const first = await render(capture, output)
    const lightId = resolveLighting(model, 'all', 'clean', capture.controls).fixtures.map(s => s.entityId ?? s.id)[0]
    assert.ok(lightId)
    const secondFrame = { ...capture, camera: { ...camera, fov: camera.fov + 5 },
      controls: { windows: false, sources: { [lightId]: false } } }
    const next = path.join(output, 'second')
    await mkdir(next)
    const second = await render(secondFrame, next)
    assert.equal(first.sceneFile, second.sceneFile)
    assert.equal(sceneReads, 1)
    const meta = JSON.parse(await readFile(second.metadataFile, 'utf8'))
    assert.deepEqual(meta.camera, secondFrame.camera)
    assert.deepEqual(meta.lightingSchedule, resolveLighting(model, 'all', 'clean', secondFrame.controls))
    assert.equal(meta.emitterLevels[lightId], 0)
    assert.equal(meta.lightingSchedule.windows.length, 0)
    const previous = JSON.parse(await readFile(first.metadataFile, 'utf8'))
    assert.deepEqual(previous.camera, camera)
    assert.equal(previous.emitterLevels[lightId], 1)
    assert.ok(previous.lightingSchedule.windows.length > 0)
    assert.deepEqual(meta.geometry, previous.geometry)

    const gltfNodes = async (file: string) => {
      const glb = await readFile(file)
      const json = glb.subarray(20, 20 + glb.readUInt32LE(12))
      return JSON.parse(json.toString()).nodes as {
        extras?: { opening?: { id: string; kind: string } }; matrix?: number[]
      }[]
    }
    const baseline = await gltfNodes(first.sceneFile)
    const hinge = baseline.find(n => n.extras?.opening?.kind === 'rotation')!
    const runner = baseline.find(n => n.extras?.opening?.kind === 'translation')!
    assert.ok(hinge && runner)
    const hingeId = hinge.extras!.opening!.id, runnerId = runner.extras!.opening!.id
    const openings = { [hingeId]: .35, [runnerId]: .6 }
    const posedDir = path.join(output, 'posed')
    await mkdir(posedDir)
    const posed = await render({ ...capture, openings }, posedDir)
    assert.notEqual(posed.sceneFile, first.sceneFile)
    const posedNodes = await gltfNodes(posed.sceneFile)
    for (const leaf of [hinge, runner]) {
      const id = leaf.extras!.opening!.id
      assert.notDeepEqual(posedNodes.find(n => n.extras?.opening?.id === id)?.matrix, leaf.matrix)
    }
    const posedMeta = JSON.parse(await readFile(posed.metadataFile, 'utf8'))
    assert.notDeepEqual(posedMeta.geometry, previous.geometry)
    assert.deepEqual(posedMeta.designPreset.openings, openings)
    const reversedKeys = { [runnerId]: .6, [hingeId]: .35 }
    const newCamera = await render({ ...secondFrame, openings: reversedKeys }, next)
    assert.equal(newCamera.sceneFile, posed.sceneFile)
    assert.equal(sceneReads, 2)
    assert.equal((await render(capture, next)).sceneFile, first.sceneFile)
    await assert.rejects(render({ ...capture, openings: { [hingeId]: 1.5 } }, next), /Invalid opening pose/)
    await assert.rejects(render({ ...capture, openings: { unknown: 1 } }, next))
    await assert.rejects(render({ ...capture, recipeId: 'stale' }, next), /Stale preset/)
    await assert.rejects(render({ ...capture, camera: { ...camera, fov: 200 } }, next), /Invalid interior camera/)
  } finally {
    await rm(output, { recursive: true, force: true })
  }
})
