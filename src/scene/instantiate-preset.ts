import { Group, Mesh, type Material, type MeshPhysicalMaterial } from 'three'
import { disposeTree, retainSceneMaterials } from './canonical.ts'
import { presetModel, type PresetRecipe } from './preset-recipe.ts'
import { unpackPresetScene } from './unpack-preset.ts'

interface PaintState {
  recipe: PresetRecipe
  inside: boolean
  finishes: Map<string, MeshPhysicalMaterial>
  parts: Map<string, { mesh: Mesh; original: Material | Material[] }>
  lastPaint?: PresetRecipe['paints'][string]
}
const paintStates = new WeakMap<Group, PaintState>()

/** Apply only the material slots baked for this swatch. Geometry and camera stay in place. */
export function repaintViewerPreset(root: Group, colorId: string) {
  const state = paintStates.get(root)
  if (!state) throw new Error('Expected a compiled design preset')
  const { recipe, inside, finishes, parts } = state
  const model = presetModel(recipe, colorId, inside)
  const paint = colorId === 'current' ? undefined : recipe.paints[colorId]
  if (state.lastPaint !== paint) {
    for (const id of Object.keys(state.lastPaint?.bindings ?? {})) {
      const part = parts.get(id)!
      part.mesh.material = part.original
    }
    for (const [id, names] of Object.entries(paint?.bindings ?? {})) {
      parts.get(id)!.mesh.material = Array.isArray(names) ? names.map(name => finishes.get(name)!) : finishes.get(names)!
    }
    state.lastPaint = paint
  }
  return model
}

export function instantiateViewerPreset(
  recipe: PresetRecipe, colorId: string, inside: boolean,
  finishes: Map<string, MeshPhysicalMaterial>, packs: ArrayBuffer[],
) {
  const pose = inside ? recipe.poses.inside : recipe.poses.outside
  const root = new Group()
  retainSceneMaterials(root, finishes.values())
  try {
    root.name = 'canonical-apartment'
    root.userData = { ...recipe.rootData }
    for (const bytes of packs) {
      const group = unpackPresetScene(bytes, finishes)
      for (const entity of [...group.children]) root.add(entity)
    }
    const order = new Map(recipe.source.objects.map((e, i) => [e.id, i]))
    root.children.sort((a, b) => order.get(a.userData.entityId)! - order.get(b.userData.entityId)!)
    root.updateMatrixWorld(true)
    const bounds = [...recipe.fixedBounds, ...pose.bounds]
      .sort((a, b) => order.get(a.entityId)! - order.get(b.entityId)!)
    const affected = new Set(Object.values(recipe.paints).flatMap(paint => Object.keys(paint.bindings)))
    const parts: PaintState['parts'] = new Map()
    root.traverse(o => {
      if (o instanceof Mesh && affected.has(o.userData.partId)) parts.set(o.userData.partId, { mesh: o, original: o.material })
    })
    paintStates.set(root, { recipe, inside, finishes, parts })
    return { root, model: repaintViewerPreset(root, colorId), bounds }
  } catch (error) {
    disposeTree(root)
    throw error
  }
}
