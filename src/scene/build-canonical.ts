import * as T from 'three'
import { parseApartment, type Apartment } from '../domain/schema.ts'
import { createEntity } from './components.ts'
import { buildMaterials, applyMetricUVs } from './materials.ts'

export async function buildCanonical(input: Apartment): Promise<T.Group> {
  const a = parseApartment(input)
  return canonicalEntities(a, await buildMaterials(a.materials))
}

/** Both preset compilation and custom model export use the same geometry and metric UVs. */
export function canonicalEntities(a: Apartment, materials: Map<string, T.MeshPhysicalMaterial>, entities = a.objects): T.Group {
  const root = new T.Group()
  root.name = 'canonical-apartment'
  root.userData = {
    schemaVersion: 1,
    revision: a.revision,
    units: 'm',
    sourceUnits: 'mm',
    interiorCameras: Object.fromEntries(
      a.rooms.filter((r) => r.interiorCamera).map((r) => [r.id, r.interiorCamera]),
    ),
  }
  for (const e of entities) {
    if (['DimensionLine', 'RoomLabel'].includes(e.kind)) continue
    const scopedMaterials = e.materialOverrides ? new Map(materials) : materials
    for (const [from, to] of Object.entries(e.materialOverrides ?? {}))
      scopedMaterials.set(from, materials.get(to)!)
    root.add(createEntity(e, a, scopedMaterials))
  }
  root.updateMatrixWorld(true)
  applyMetricUVs(root)
  return root
}
