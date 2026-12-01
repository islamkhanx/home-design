import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import * as T from 'three'
import {
  ensureViewerPresets,
  presetDirectory,
  readPresetModel,
} from '../scripts/compile-viewer-presets.mjs'
import { applyDesignStudy, DESIGN_VARIANTS } from '../src/domain/design-variants.ts'
import {
  applyKitchenLivingWallColor,
  kitchenLivingWallColors,
} from '../src/domain/kitchen-living-wall-colors.ts'
import { parseApartment } from '../src/domain/schema.ts'
import { buildCanonical, disposeTree, geometryManifest } from '../src/scene/canonical.ts'
import { presetModel, type PresetCatalog, type PresetRecipe } from '../src/scene/preset-recipe.ts'
import { loadViewerPreset, repaintViewerPreset } from '../src/scene/viewer-presets.ts'
import { prepareWalkthroughApartment } from '../src/scene/walking-space.ts'
import { createOpeningController } from '../src/scene/openings.ts'

async function readRecipe(filename: string): Promise<PresetRecipe> {
  return JSON.parse(gunzipSync(await readFile(path.join(presetDirectory, filename))).toString())
}

test('all published designs, paint samples and door poses resolve to their exact authoring models', async () => {
  const catalog: PresetCatalog = await ensureViewerPresets()
  const source = parseApartment(
    JSON.parse(await readFile(new URL('../src/data/apartment.json', import.meta.url), 'utf8')),
  )
  const studyIds = DESIGN_VARIANTS.filter(
    (study) => study.id === 'current' || study.category === 'concept',
  ).map((study) => study.id)
  assert.deepEqual(Object.keys(catalog.studies).sort(), studyIds.sort())

  // Compare the serialized model sent to Cycles, including material ordering used by the source hash.
  for (const id of studyIds) {
    const recipe = await readRecipe(catalog.studies[id])
    const study = applyDesignStudy(source, id)
    for (const color of [undefined, ...kitchenLivingWallColors]) {
      const painted = color ? applyKitchenLivingWallColor(study, color) : study
      const colorId = color?.id ?? 'current'
      for (const inside of [false, true]) {
        const expected = inside ? prepareWalkthroughApartment(painted) : painted
        assert.equal(
          JSON.stringify(presetModel(recipe, colorId, inside)),
          JSON.stringify(expected),
          id + '/' + colorId + '/' + inside,
        )
      }
    }
  }
  const snapshot = await readPresetModel('current', 'current', false, catalog.studies.current)
  assert.deepEqual(snapshot, source)
  await assert.rejects(
    readPresetModel('current', 'current', true, 'superseded.json.gz'),
    /Пресет обновился/,
  )
  assert.throws(
    () => presetModel({ paints: {} } as PresetRecipe, 'missing-paint', true),
    /Unknown preset paint/,
  )
})

function meshMaterials(root: T.Group) {
  const byId = new Map<string, string | string[]>()
  root.traverse((node) => {
    if (node instanceof T.Mesh)
      byId.set(
        node.userData.partId,
        Array.isArray(node.material) ? node.material.map((m) => m.name) : node.material.name,
      )
  })
  return byId
}

test('the public loader reads the active packs, swaps only paint bindings and retains both door poses', async (t) => {
  const catalog: PresetCatalog = await ensureViewerPresets()
  const source = parseApartment(
    JSON.parse(await readFile(new URL('../src/data/apartment.json', import.meta.url), 'utf8')),
  )
  const requested: string[] = []
  const assetNames = new Set(['catalog.json', ...catalog.assets])
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(url.startsWith('/presets/'))
    const name = url.slice('/presets/'.length)
    assert.ok(assetNames.has(name), name)
    requested.push(name)
    const bytes = await readFile(path.join(presetDirectory, name))
    return new Response(bytes)
  })
  // Node has no image element. Real asset names and all scene, texture-binding and
  // paint logic pass through the same paths as the web viewer.
  t.mock.method(T.TextureLoader.prototype, 'loadAsync', async (url: string) => {
    assert.ok(url.startsWith('/presets/'))
    const name = url.slice('/presets/'.length)
    assert.ok(assetNames.has(name), name)
    requested.push(name)
    return new T.Texture()
  })

  const [firstPaint, nextPaint] = kitchenLivingWallColors
  for (const [studyId, inside] of [
    ['current', false],
    ['current', true],
    ['loft', true],
  ] as const) {
    const loaded = await loadViewerPreset(studyId, 'current', inside)
    try {
      const study = applyDesignStudy(source, studyId)
      const initial = inside ? prepareWalkthroughApartment(study) : study
      const canonical = await buildCanonical(initial)
      try {
        assert.deepEqual(loaded.bounds, geometryManifest(canonical))
        assert.deepEqual(geometryManifest(loaded.root), loaded.bounds)
        assert.deepEqual(meshMaterials(loaded.root), meshMaterials(canonical))
        assert.equal(loaded.recipeId, catalog.studies[studyId])
      } finally {
        disposeTree(canonical)
      }
      const original = meshMaterials(loaded.root)
      const controller = createOpeningController(loaded.root)
      const leaf = controller.openings[0]
      assert.ok(leaf, 'the compiled scene must expose an opening')
      const poses = { [leaf.id]: .45 }
      controller.restore(poses, true)
      const moved = geometryManifest(loaded.root)
      const parts = moved.filter(p => p.entityId === leaf.entityId)
      assert.ok(parts.length)
      assert.notDeepEqual(parts, loaded.bounds.filter(p => p.entityId === leaf.entityId))
      assert.deepEqual(controller.snapshot(), poses)
      const geometryIds: string[] = []
      loaded.root.traverse((n) => {
        if (n instanceof T.Mesh) geometryIds.push(n.geometry.uuid)
      })
      const loadsBeforePaint = requested.length
      for (const color of [firstPaint, nextPaint, firstPaint]) {
        const model = repaintViewerPreset(loaded.root, color.id)
        assert.deepEqual(controller.snapshot(), poses, 'a wall repaint preserves the current opening poses')
        const expected = await buildCanonical(applyKitchenLivingWallColor(initial, color))
        try {
          const names = meshMaterials(loaded.root)
          assert.deepEqual(names, meshMaterials(expected))
          assert.deepEqual(model, applyKitchenLivingWallColor(initial, color))
        } finally {
          disposeTree(expected)
        }
      }
      repaintViewerPreset(loaded.root, 'current')
      assert.deepEqual(meshMaterials(loaded.root), original)
      const finalIds: string[] = []
      loaded.root.traverse((n) => {
        if (n instanceof T.Mesh) finalIds.push(n.geometry.uuid)
      })
      assert.deepEqual(finalIds, geometryIds)
      assert.equal(requested.length, loadsBeforePaint, 'repainting may not request assets')
      assert.throws(() => repaintViewerPreset(loaded.root, 'missing-paint'), /Unknown preset paint/)
    } finally {
      disposeTree(loaded.root)
    }
  }
  for (const recipeId of Object.values(catalog.studies).filter(
    (id) => id !== catalog.studies.current && id !== catalog.studies.loft,
  ))
    assert.ok(!requested.includes(recipeId), 'unselected recipe must remain unloaded')
  await assert.rejects(
    loadViewerPreset('__proto__', 'current', true),
    /Неизвестный вариант дизайна/,
  )
})
