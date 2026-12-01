import * as T from 'three'
import type { Object3D } from 'three/src/core/Object3D.js'
import type { Apartment } from '../domain/schema.ts'
import { roomElectricalPoints } from '../domain/electrical.ts'
export { buildCanonical, canonicalEntities } from './build-canonical.ts'
export type ViewMode = 'dollhouse' | 'plan' | 'interior' | 'free' | 'ceiling' | 'electrical'
export function applyVisibility(
  root: T.Group,
  a: Apartment,
  room: string,
  mode: ViewMode,
  cutaway: boolean,
  showCeilings = false,
) {
  root.userData.activeRoom = room
  const electrical = roomElectricalPoints(a, room)
  const relatedPoints = new Set(electrical.map(e => e.id))
  const hostWalls = new Set(
    electrical
      .map((e) => e.electrical!.wallId),
  )
  const byId = new Map(a.objects.map(entity => [entity.id, entity]))
  for (const g of root.children) {
    const e = byId.get(g.userData.entityId)!
    // Interior cameras look through real openings into adjacent spaces. Filtering
    // those spaces by room leaves missing walls, floors and reflections.
    const inRoom =
      mode === 'interior' ||
      room === 'all' ||
      e.roomId === room ||
      relatedPoints.has(e.id) ||
      (e.sharedWith?.includes(room) ?? false) ||
      hostWalls.has(e.id)
    const ceilingPart = ['Ceiling', 'Spotlight', 'TrackLight', 'Pendant'].includes(e.kind) || e.params?.fixture === 'curtainTrack'
    let shown = true
    if (mode === 'ceiling') shown = ceilingPart
    else if (mode === 'electrical')
      shown = ['Floor', 'Wall', 'Window', 'Socket', 'Switch'].includes(e.kind)
    else if (mode === 'plan') shown = !ceilingPart
    else if (mode === 'dollhouse' || mode === 'free')
      shown = e.kind === 'Ceiling' ? showCeilings : !(cutaway && e.cutaway)
    g.visible = e.visible !== false && inRoom && shown
  }
  // Wall-mounted details must never remain suspended after a wall is hidden.
  const visible = new Set(root.children.filter((g) => g.visible).map((g) => g.userData.entityId))
  for (const g of root.children) {
    const e = byId.get(g.userData.entityId)!
    const wallId = e.electrical?.wallId ?? e.attach?.wallId
    if (wallId && !visible.has(wallId)) g.visible = false
  }
}
// A compiled preset can retain inactive paints and base finishes for the next paint switch.
const retainedMaterials = new WeakMap<Object3D, Iterable<T.Material>>()
export function retainSceneMaterials(root: Object3D, materials: Iterable<T.Material>) {
  retainedMaterials.set(root, materials)
}
export function disposeTree(root: Object3D) {
  const geometries = new Set<T.BufferGeometry>(),
    materials = new Set<T.Material>(retainedMaterials.get(root)),
    textures = new Set<T.Texture>()
  root.traverse((o) => {
    const m = o as T.Mesh
    if (m.geometry) geometries.add(m.geometry)
    for (const mat of Array.isArray(m.material) ? m.material : m.material ? [m.material] : []) {
      materials.add(mat)
    }
  })
  geometries.forEach((g) => g.dispose())
  retainedMaterials.delete(root)
  materials.forEach((m) => {
    for (const v of Object.values(m)) if (v instanceof T.Texture) textures.add(v)
    m.dispose()
  })
  textures.forEach((t) => t.dispose())
}
export function geometryManifest(root: Object3D) {
  root.updateMatrixWorld(true)
  const parts: { id: string; entityId: string; min: number[]; max: number[]; triangles: number }[] =
    []
  root.traverse((o) => {
    if (!(o instanceof T.Mesh)) return
    const b = new T.Box3().setFromObject(o, true)
    parts.push({
      id: o.userData.partId,
      entityId: o.userData.entityId,
      min: b.min.toArray(),
      max: b.max.toArray(),
      triangles: (o.geometry.index?.count ?? o.geometry.attributes.position.count) / 3,
    })
  })
  return parts
}
export function visibleEntities(root: Object3D) {
  return root.children.filter((o) => o.visible).map((o) => o.userData.entityId as string)
}
