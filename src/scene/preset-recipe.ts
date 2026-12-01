import type { Apartment, Entity, MaterialDef } from '../domain/schema.ts'
import type { geometryManifest } from './canonical.ts'
import type { PresetMaterialRecipes } from './preset-materials.ts'

export interface PresetCatalog {
  version: 1
  studies: Record<string, string>
  assets: string[]
}
interface PaintRecipe {
  objects: Record<string, Entity>
  finish: MaterialDef
  bindings: Record<string, string | string[]>
}
type Bounds = ReturnType<typeof geometryManifest>
export interface PresetRecipe {
  source: Apartment
  paints: Record<string, PaintRecipe>
  materials: PresetMaterialRecipes
  openDoors: Record<string, Entity>
  rootData: Record<string, unknown>
  rooms: string[]
  fixedBounds: Bounds
  poses: { inside: { mesh: string; bounds: Bounds }; outside: { mesh: string; bounds: Bounds } }
}

/** Reconstitute the exact compiled model for documents, controls and Cycles metadata. */
export function presetModel(recipe: PresetRecipe, colorId: string, inside: boolean): Apartment {
  if (colorId !== 'current' && !Object.hasOwn(recipe.paints, colorId))
    throw new Error('Unknown preset paint: ' + colorId)
  const paint = colorId === 'current' ? undefined : recipe.paints[colorId]
  if (!paint && !inside) return recipe.source
  const source = recipe.source
  let materials = source.materials
  if (paint) {
    materials = materials.some(m => m.id === paint.finish.id)
      ? materials.map(m => m.id === paint.finish.id ? paint.finish : m)
      : [...materials, paint.finish]
  }
  return { ...source, materials, objects: source.objects.map(entity =>
    (inside && recipe.openDoors[entity.id]) || paint?.objects[entity.id] || entity) }
}
