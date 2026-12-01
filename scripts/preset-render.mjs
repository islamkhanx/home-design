import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { disposeTree, geometryManifest } from '../src/scene/canonical.ts'
import { createOpeningController } from '../src/scene/openings.ts'
import { resolveLighting } from '../src/scene/lighting.ts'
import { renderNotice } from '../src/scene/provenance.ts'
import { compileHeadlessScene } from './export-headless.mjs'

const vector = value => Array.isArray(value) && value.length === 3 &&
  value.every(n => Number.isFinite(n) && Math.abs(n) < 1e5)

function validateCapture({ studyId, colorId, recipeId, room, lighting, controls, camera, openings }) {
  if (![studyId, colorId, recipeId, room].every(id => typeof id === 'string' && id.length > 0 && id.length <= 180))
    throw new Error('Invalid preset reference.')
  if (openings !== undefined && (openings === null || typeof openings !== 'object' || Array.isArray(openings) ||
      Object.values(openings).some(pose => !Number.isFinite(pose) || pose < 0 || pose > 1)))
    throw new Error('Invalid opening pose.')
  if (!['day', 'clean', 'evening'].includes(lighting) || typeof controls?.windows !== 'boolean' ||
      !controls.sources || typeof controls.sources !== 'object' || Array.isArray(controls.sources) ||
      Object.values(controls.sources).some(value => typeof value !== 'boolean'))
    throw new Error('Invalid lighting controls.')
  if (camera?.type !== 'perspective' || ![camera.position, camera.target, camera.up].every(vector) ||
      ![camera.fov, camera.near, camera.far].every(Number.isFinite) ||
      !(camera.fov >= 20 && camera.fov <= 120) || !(camera.near > 0 && camera.far > camera.near && camera.far <= 1e5))
    throw new Error('Invalid interior camera.')
}

function fixturePowers(fixtures) {
  const powers = new Map()
  for (const fixture of fixtures) {
    const id = fixture.entityId ?? fixture.id
    powers.set(id, (powers.get(id) ?? 0) + fixture.power)
  }
  return powers
}

/** Camera and light changes can share the full-power GLB for the same preset and leaf positions. */
export function createPresetRenderer(readModel, readScene) {
  const compiled = new Map()
  return async (capture, output) => {
    validateCapture(capture)
    const { studyId, colorId, recipeId, room, controls, lighting, camera, openings = {} } = capture
    const openingIds = Object.keys(openings).sort()
    const key = JSON.stringify([studyId, colorId, recipeId, openingIds.map(id => [id, openings[id]])])
    let asset = compiled.get(key)
    let model
    if (asset) {
      // The installed catalog rejects a recipe from an older open tab.
      model = await readModel(studyId, colorId, true, recipeId)
    } else {
      const snapshot = await readScene(studyId, colorId, true, recipeId)
      model = snapshot.model
      if (openingIds.length) {
        try {
          createOpeningController(snapshot.root).restore(openings, true)
          snapshot.bounds = geometryManifest(snapshot.root)
        } catch (error) {
          disposeTree(snapshot.root)
          throw error
        }
      }
      const scene = await compileHeadlessScene({ snapshot, view: 'interior', lighting: 'clean' })
      try {
        const sceneFile = path.join(output, 'scene.glb')
        await writeFile(sceneFile, scene.glb)
        asset = { sceneFile, metadata: scene.shotMetadata('all') }
        if (compiled.size >= 4) compiled.delete(compiled.keys().next().value)
        compiled.set(key, asset)
      } finally {
        scene.dispose()
      }
    }
    if (room !== 'all' && !model.rooms.some(r => r.id === room && r.polygon)) throw new Error('Unknown room')
    const base = asset.metadata
    const lightingSchedule = resolveLighting(model, 'all', lighting, controls)
    const effective = fixturePowers(lightingSchedule.fixtures)
    const emitterLevels = Object.fromEntries([...fixturePowers(base.lights)].map(([id, power]) =>
      [id, (effective.get(id) ?? 0) / power]))
    const metadata = { ...base, roomId: room, camera, cameraPresets: { ...base.cameraPresets, interior: camera },
      renderNotice: renderNotice(model, room), lightingPreset: lighting, lightingSchedule, emitterLevels,
      lights: lightingSchedule.fixtures, photorealLights: lightingSchedule.fixtures,
      designPreset: { studyId, colorId, recipeId, ...(openingIds.length ? { openings } : {}) },
    }
    const metadataFile = path.join(output, 'scene.metadata.json')
    await writeFile(metadataFile, JSON.stringify(metadata, null, 2))
    return { sceneFile: asset.sceneFile, metadataFile }
  }
}
