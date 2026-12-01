import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { projectRoot } from './blender-runtime.mjs'
import { png } from './rgba-png.mjs'
import { patternKey, proceduralPixels } from '../src/scene/materials.ts'

// Each build owns its asset writer. Reuse the generated swatches across its presets.
const swatchesByWriter = new WeakMap()

async function photoAsset(url, writeAsset) {
  if (!url) return
  if (!/^\/textures\/[^?#]+\.(png|jpe?g)$/i.test(url) || url.includes('..'))
    throw new Error(`Unsupported local texture: ${url}`)
  let bytes
  try {
    bytes = await readFile(path.join(projectRoot, 'public', url))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  return writeAsset(bytes, /\.png$/i.test(url) ? 'png' : 'jpg')
}

/**
 * @param {import('../src/domain/schema.ts').MaterialDef[]} defs
 * @param {(bytes: Buffer, extension: string) => Promise<string>} writeAsset
 * @returns {Promise<import('../src/scene/preset-materials.ts').PresetMaterialRecipes>}
 */
export async function compilePresetMaterials(defs, writeAsset) {
  const recipes = Object.create(null)
  const swatches = swatchesByWriter.get(writeAsset) ?? new Map()
  swatchesByWriter.set(writeAsset, swatches)
  for (const def of defs) {
    const patterned = def.surface && def.surface !== 'plain'
    if (!patterned && !def.texture && !def.normalTexture) continue
    const [photo, suppliedNormal] = await Promise.all([
      photoAsset(def.texture, writeAsset), photoAsset(def.normalTexture, writeAsset),
    ])
    const recipe = {}
    if (patterned) {
      const key = patternKey(def)
      // Delay channel encoding until it is used (photographs supersede the generated colour).
      const maps = swatches.get(key) ?? new Map()
      swatches.set(key, maps)
      const save = async channel => {
        if (!maps.has(channel)) {
          const pixels = proceduralPixels(def)
          const encoded = png(pixels[channel], pixels.size, false)
          const pending = Promise.resolve(writeAsset(encoded, 'png')).catch(error => {
            maps.delete(channel)
            throw error
          })
          maps.set(channel, pending)
        }
        return maps.get(channel)
      }
      if (!photo) recipe.color = await save('colors')
      if (!suppliedNormal) recipe.normal = await save('normals')
      recipe.roughness = await save('rough')
    }
    if (photo) { recipe.color = photo; recipe.photo = true }
    if (suppliedNormal) { recipe.normal = suppliedNormal; recipe.suppliedNormal = true }
    if ((def.texture && !photo) || (def.normalTexture && !suppliedNormal))
      recipe.fallback = {
        ...(def.texture && !photo ? { color: def.texture } : {}),
        ...(def.normalTexture && !suppliedNormal ? { normal: def.normalTexture } : {}),
      }
    recipes[def.id] = recipe
  }
  return recipes
}
