import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as T from 'three'
import type { Object3D } from 'three/src/core/Object3D.js'
import { packPresetScene } from '../scripts/pack-preset-scene.mjs'
import { parseApartment } from '../src/domain/schema.ts'
import { buildCanonical, disposeTree, geometryManifest } from '../src/scene/canonical.ts'
import { buildMaterials } from '../src/scene/materials.ts'
import { unpackPresetScene } from '../src/scene/unpack-preset.ts'

function asArrayBuffer(buffer: Buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length) as ArrayBuffer
}

test('the compiled apartment matches the canonical parts, material bindings, shadows and mesh buffers', async () => {
  const source = parseApartment(
    JSON.parse(readFileSync(new URL('../src/data/apartment.json', import.meta.url), 'utf8')),
  )
  const original = await buildCanonical(source)
  const bytes = packPresetScene(original)
  const loaded = unpackPresetScene(asArrayBuffer(bytes), await buildMaterials(source.materials))
  try {
    assert.deepEqual(geometryManifest(loaded), geometryManifest(original))
    const list = (root: Object3D) => {
      const nodes: Object3D[] = []
      root.traverse((node) => nodes.push(node))
      return nodes
    }
    const expected = list(original),
      actual = list(loaded)
    assert.equal(actual.length, expected.length)
    const materialPairs = new Map<T.Material, T.Material>()
    for (const [index, node] of expected.entries()) {
      const other = actual[index]
      assert.deepEqual(other.userData, node.userData)
      assert.equal(other.name, node.name)
      assert.equal(other.castShadow, node.castShadow)
      assert.equal(other.receiveShadow, node.receiveShadow)
      assert.equal(other.visible, node.visible)
      assert.ok(
        other.matrix.elements.every((value, i) => value === node.matrix.elements[i]),
        node.name,
      )
      if (!(node instanceof T.Mesh)) continue
      assert.ok(other instanceof T.Mesh)
      assert.deepEqual(other.geometry.groups, node.geometry.groups)
      assert.deepEqual(other.geometry.index?.array, node.geometry.index?.array)
      for (const key of Object.keys(node.geometry.attributes))
        assert.deepEqual(
          other.geometry.getAttribute(key).array,
          node.geometry.getAttribute(key).array,
        )
      const a = [node.material].flat(),
        b = [other.material].flat()
      assert.equal(b.length, a.length)
      for (const [i, material] of a.entries()) {
        if (materialPairs.has(material)) assert.equal(b[i], materialPairs.get(material))
        materialPairs.set(material, b[i])
        for (const property of [
          'name',
          'metalness',
          'roughness',
          'transmission',
          'color',
          'emissive',
          'emissiveIntensity',
          'side',
        ])
          assert.deepEqual(b[i][property], material[property], node.name + '/' + property)
      }
    }
    assert.equal(
      new Set(materialPairs.values()).size,
      materialPairs.size,
      'each fixture keeps its own diffuser instance',
    )
  } finally {
    disposeTree(original)
    disposeTree(loaded)
  }
})

test('equal mesh data shares geometry, changed UVs keep their own geometry and reuse positions', () => {
  const finish = new T.MeshPhysicalMaterial()
  finish.name = finish.userData.materialId = 'stone'
  const root = new T.Group()
  const box = new T.BoxGeometry()
  const different = box.clone()
  different.attributes.uv.setXY(0, 0.123, 0.456)
  for (const geo of [box, box.clone(), different]) root.add(new T.Mesh(geo, finish))
  const packed = asArrayBuffer(packPresetScene(root))
  const loaded = unpackPresetScene(packed, new Map([['stone', finish]]))
  try {
    const [a, b, c] = loaded.children as T.Mesh[]
    assert.equal(a.geometry, b.geometry)
    assert.notEqual(a.geometry, c.geometry)
    assert.equal(a.geometry.attributes.position, c.geometry.attributes.position)
    assert.notEqual(a.geometry.attributes.uv, c.geometry.attributes.uv)
    assert.ok(a.geometry.boundingBox && a.geometry.boundingSphere)
    assert.throws(() => unpackPresetScene(packed, new Map()), /Unknown compiled finish/)
    assert.throws(
      () => unpackPresetScene(new ArrayBuffer(0), new Map()),
      /Unsupported compiled scene/,
    )
  } finally {
    disposeTree(root)
    disposeTree(loaded)
  }
})
