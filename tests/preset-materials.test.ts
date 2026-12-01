import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import * as T from 'three'
import type { MaterialDef } from '../src/domain/schema.ts'
import { compilePresetMaterials } from '../scripts/compile-preset-materials.mjs'
import { loadPresetMaterials } from '../src/scene/preset-materials.ts'
import { proceduralPixels } from '../src/scene/materials.ts'

const stone: MaterialDef = {
  id: 'stone', name: 'Stone', surface: 'stone', color: '#eeeeee',
  roughness: .8, metalness: 0, tileSize: [1.2, .6],
}

test('compiled swatches reproduce canonical pixels, sampling and source-only fallback', async t => {
  const defs: MaterialDef[] = [stone, { ...stone, id: 'other-stone', texture: '/textures/missing.jpg' }]
  const assets = new Map<string, Buffer>()
  let writes = 0
  const save = async (bytes: Buffer, ext: string) => {
    writes++
    const hash = createHash('sha256').update(bytes).digest('hex') + '.' + ext
    assets.set(hash, bytes)
    return hash
  }
  const recipes = await compilePresetMaterials(defs, save)
  assert.equal(writes, 3, 'each common map is baked once across materials')
  await compilePresetMaterials(defs, save)
  assert.equal(writes, 3, 'presets in the same build share baked maps')
  assert.equal(recipes.stone.color, recipes['other-stone'].color)
  assert.deepEqual(recipes['other-stone'].fallback, { color: '/textures/missing.jpg' })

  const pixels = proceduralPixels(stone)!
  for (const [asset, raw] of [
    [recipes.stone.color!, pixels.colors], [recipes.stone.normal!, pixels.normals], [recipes.stone.roughness!, pixels.rough],
  ] as const) {
    const png = assets.get(asset)!
    const source = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    assert.equal(png.toString('ascii', 37, 41), 'IDAT')
    const scanlines = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))
    for (let i = 0; i < pixels.size; i++) {
      const start = i * (pixels.size * 4 + 1)
      assert.equal(scanlines[start], 0)
      assert.equal(Buffer.compare(scanlines.subarray(start + 1, start + 1 + pixels.size * 4),
        source.subarray(i * pixels.size * 4, (i + 1) * pixels.size * 4)), 0)
    }
  }

  const loads: string[] = []
  t.mock.method(T.TextureLoader.prototype, 'loadAsync', async (url: string) => {
    loads.push(url)
    return new T.Texture()
  })
  const materials = await loadPresetMaterials(defs, recipes, name => '/presets/' + name)
  assert.equal(loads.length, 3)
  const material = materials.get(stone.id)!
  const other = materials.get('other-stone')!
  assert.equal(material.normalMap, other.normalMap)
  assert.equal(material.map, other.map)
  assert.deepEqual(other.userData.textureFallback, { color: '/textures/missing.jpg' })
  assert.deepEqual(material.normalScale.toArray(), [.4, .4])
  assert.equal(material.map?.flipY, true)
  assert.equal(material.map?.colorSpace, T.SRGBColorSpace)
  assert.equal(material.normalMap?.colorSpace, T.NoColorSpace)
  assert.equal(material.roughnessMap?.wrapT, T.RepeatWrapping)
})

test('product maps preserve repeat, tile scale, normal orientation and photographic Y flip', async t => {
  t.mock.method(T.TextureLoader.prototype, 'loadAsync', async () => new T.Texture())
  const photo: MaterialDef = { ...stone, texture: '/textures/p.jpg', normalTexture: '/textures/n.png', repeat: [2, 3] }
  const recipes = { stone: { photo: true, suppliedNormal: true, color: 'p.jpg', normal: 'n.png', roughness: 'r.png' } }
  const material = (await loadPresetMaterials([photo], recipes, s => s)).get(stone.id)!
  assert.deepEqual(material.map!.repeat.toArray(), [2, 3])
  assert.deepEqual(material.normalMap!.repeat.toArray(), [2, 3])
  assert.deepEqual(material.roughnessMap!.repeat.toArray(), [1, 1])
  assert.deepEqual(material.userData.metersPerTile, [1.2, .6])
  assert.equal(material.map!.flipY, false)
  assert.equal(material.normalMap!.flipY, true)
  assert.equal(material.normalMap!.anisotropy, 1)
})

test('a failed map also disposes maps which finish loading later', async t => {
  const successful = new T.Texture()
  let disposed = 0
  successful.addEventListener('dispose', () => disposed++)
  let finish!: () => void
  const loading = new Promise<T.Texture>(resolve => { finish = () => resolve(successful) })
  t.mock.method(T.TextureLoader.prototype, 'loadAsync', async (url: string) => {
    if (url === 'bad') throw new Error('Unavailable')
    return loading
  })
  const result = loadPresetMaterials([stone], { stone: { color: 'bad', normal: 'slow' } }, s => s)
  finish()
  await assert.rejects(result, /Unavailable/)
  assert.equal(disposed, 1)
})
