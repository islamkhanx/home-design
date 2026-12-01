import * as T from 'three'
import type { MaterialDef } from '../domain/schema.ts'
import { materialFromDefinition } from './material-definition.ts'

export interface PresetMaterialMaps {
  color?: string
  normal?: string
  roughness?: string
  photo?: boolean
  suppliedNormal?: boolean
  fallback?: { color?: string; normal?: string }
}
export type PresetMaterialRecipes = Record<string, PresetMaterialMaps>

export function applyPresetMaterialMetadata(
  material: T.MeshPhysicalMaterial,
  recipe: PresetMaterialMaps,
  def: MaterialDef,
) {
  if (recipe.roughness) material.normalScale.set(0.4, 0.4)
  if (recipe.photo) {
    if (def.tileSize) material.userData.metersPerTile = [...def.tileSize]
    else delete material.userData.metersPerTile
  }
  if (recipe.fallback) material.userData.textureFallback = { ...recipe.fallback }
}

/** Load one preset's baked maps. Texture objects belong to this scene and its disposal cycle. */
export async function loadPresetMaterials(
  defs: MaterialDef[],
  recipes: PresetMaterialRecipes,
  resolveUrl: (asset: string) => string,
): Promise<Map<string, T.MeshPhysicalMaterial>> {
  const loader = new T.TextureLoader()
  const textures = new Map<string, Promise<T.Texture>>()
  function load(asset: string, srgb: boolean, flipY: boolean, anisotropy: number, repeat?: [number, number]) {
    const key = JSON.stringify([asset, srgb, flipY, anisotropy, repeat ?? [1, 1]])
    const existing = textures.get(key)
    if (existing) return existing
    const texture = loader.loadAsync(resolveUrl(asset)).then(map => {
      map.wrapS = map.wrapT = T.RepeatWrapping
      map.flipY = flipY
      map.anisotropy = anisotropy
      if (srgb) map.colorSpace = T.SRGBColorSpace
      if (repeat) map.repeat.set(...repeat)
      return map
    })
    textures.set(key, texture)
    return texture
  }
  const result = new Map<string, T.MeshPhysicalMaterial>()
  try {
    await Promise.all(defs.map(async def => {
      const material = materialFromDefinition(def)
      result.set(def.id, material)
      const maps = recipes[def.id]
      if (!maps) return
      applyPresetMaterialMetadata(material, maps, def)
      const [color, normal, roughness] = await Promise.all([
        maps.color && load(maps.color, true, !maps.photo, 8, maps.photo ? def.repeat : undefined),
        maps.normal && load(maps.normal, false, true, maps.suppliedNormal ? 1 : 8, maps.suppliedNormal ? def.repeat : undefined),
        maps.roughness && load(maps.roughness, false, true, 8),
      ])
      if (color) material.map = color
      if (normal) material.normalMap = normal
      if (roughness) material.roughnessMap = roughness
    }))
    return result
  } catch (error) {
    for (const loaded of await Promise.allSettled(textures.values()))
      if (loaded.status === 'fulfilled') loaded.value.dispose()
    result.forEach(material => material.dispose())
    throw error
  }
}
