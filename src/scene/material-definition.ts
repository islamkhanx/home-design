import * as T from 'three'
import type { MaterialDef } from '../domain/schema.ts'

const parquetRepeat = .08 * 8 * Math.SQRT2
/** Repeat dimensions in metres; shared by FAST UVs and embedded GLB maps. */
export function surfaceScale(def: MaterialDef): [number, number] {
  if (def.tileSize) return [...def.tileSize]
  if (def.surface === 'oak') return [0.6, 2.4]
  if (def.surface === 'brick') return [0.52, 0.3]
  if (def.surface === 'concrete' || def.surface === 'plaster') return [1, 1]
  if (def.surface === 'cork') return [.24, .24]
  if (def.surface === 'terrazzo') return [.48, .48]
  if (def.surface === 'herringbone') return [parquetRepeat, parquetRepeat]
  if (def.surface === 'glazed-tile') return [.4, .4]
  if (def.surface === 'brushed-metal') return [.16, .8]
  return [1.2, 0.6]
}
export function absoluteColor(surface: MaterialDef['surface']) {
  return surface === 'brick' || surface === 'terrazzo' || surface === 'glazed-tile'
}

export function materialFromDefinition(d: MaterialDef) {
  const material = new T.MeshPhysicalMaterial({
    color: absoluteColor(d.surface) ? '#ffffff' : d.color,
    roughness: d.roughness,
    metalness: d.metalness,
    transmission: d.transmission ?? 0,
    ior: d.ior ?? 1.5,
    thickness: 0.008,
    side: T.DoubleSide,
    emissive: d.emissive ?? '#000000',
    emissiveIntensity: d.emissiveIntensity ?? 0,
  })
  material.name = d.id
  material.userData = { materialId: d.id }
  if (d.id === 'white') {
    material.clearcoat = 0.3
    material.clearcoatRoughness = 0.18
  }
  if (d.surface && d.surface !== 'plain')
    material.userData.metersPerTile = surfaceScale(d)
  return material
}
