import { Group } from 'three'
import { instantiateViewerPreset } from './instantiate-preset.ts'
export { repaintViewerPreset } from './instantiate-preset.ts'
import { disposeTree, retainSceneMaterials } from './canonical.ts'
import { loadPresetMaterials } from './preset-materials.ts'
import type { PresetCatalog, PresetRecipe } from './preset-recipe.ts'

declare const __HOME_EMBEDDED_PRESETS__: Record<string, string> | undefined
const embedded = typeof __HOME_EMBEDDED_PRESETS__ === 'undefined' ? undefined : __HOME_EMBEDDED_PRESETS__
const assetRoot = (import.meta.env?.BASE_URL ?? '/') + 'presets/'
let catalogRequest: Promise<PresetCatalog> | undefined
const recipes = new Map<string, PresetRecipe>()
const buffers = new Map<string, ArrayBuffer>()
let cachedBytes = 0
const bufferBudget = 8 * 1024 * 1024

async function readAsset(name: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  signal?.throwIfAborted()
  let bytes: ArrayBuffer
  if (embedded) {
    const encoded = embedded[name]
    if (!encoded) throw new Error('Отсутствует файл пресета: ' + name)
    const raw = atob(encoded)
    const decoded = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) decoded[i] = raw.charCodeAt(i)
    bytes = decoded.buffer
  } else {
    const response = await fetch(assetRoot + name, {
      signal, cache: name === 'catalog.json' ? 'no-cache' : 'default',
    })
    if (!response.ok) throw new Error('Не удалось загрузить файл пресета: ' + name)
    bytes = await response.arrayBuffer()
  }
  // Some static hosts set Content-Encoding for .gz files and the browser decodes them first.
  const magic = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength))
  if (magic[0] === 0x1f && magic[1] === 0x8b)
    bytes = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  signal?.throwIfAborted()
  return bytes
}
async function readJson<T>(name: string, signal?: AbortSignal): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await readAsset(name, signal)))
}
function catalog() {
  catalogRequest ??= readJson<PresetCatalog>('catalog.json').then(value => {
    if (value.version !== 1) throw new Error('Неизвестный формат каталога пресетов')
    return value
  }).catch(error => { catalogRequest = undefined; throw error })
  return catalogRequest
}
async function meshBytes(name: string, signal?: AbortSignal) {
  let bytes = buffers.get(name)
  if (bytes) {
    buffers.delete(name)
    buffers.set(name, bytes)
    return bytes
  }
  bytes = await readAsset(name, signal)
  if (!buffers.has(name) && bytes.byteLength <= bufferBudget) {
    while (cachedBytes + bytes.byteLength > bufferBudget) {
      const first = buffers.keys().next().value!
      cachedBytes -= buffers.get(first)!.byteLength
      buffers.delete(first)
    }
    buffers.set(name, bytes)
    cachedBytes += bytes.byteLength
  }
  return bytes
}
function textureUrl(file: string) {
  if (!embedded) return assetRoot + file
  const data = embedded[file]
  if (!data) throw new Error('Отсутствует текстура пресета: ' + file)
  return 'data:image/' + (file.endsWith('.png') ? 'png' : 'jpeg') + ';base64,' + data
}

export async function loadViewerPreset(studyId: string, colorId: string, inside: boolean, signal?: AbortSignal) {
  const { studies } = await catalog()
  if (!Object.hasOwn(studies, studyId)) throw new Error('Неизвестный вариант дизайна: ' + studyId)
  const recipeId = studies[studyId]
  let recipe = recipes.get(recipeId)
  if (!recipe) {
    recipe = await readJson<PresetRecipe>(recipeId, signal)
    // Room packs are shared separately. Keep only the last few parsed model snapshots.
    if (recipes.size >= 4) recipes.delete(recipes.keys().next().value!)
    recipes.set(recipeId, recipe)
  }
  signal?.throwIfAborted()
  const pose = inside ? recipe.poses.inside : recipe.poses.outside
  const defs = new Map(recipe.source.materials.map(def => [def.id, def]))
  for (const { finish } of Object.values(recipe.paints)) defs.set(finish.id, finish)
  const [buffersResult, materialsResult] = await Promise.allSettled([
    Promise.all([...recipe.rooms, pose.mesh].map(name => meshBytes(name, signal))),
    loadPresetMaterials([...defs.values()], recipe.materials, textureUrl),
  ])
  if (materialsResult.status === 'rejected') throw materialsResult.reason
  const finishes = materialsResult.value
  if (buffersResult.status === 'rejected' || signal?.aborted) {
    const unused = new Group()
    retainSceneMaterials(unused, finishes.values())
    disposeTree(unused)
    if (buffersResult.status === 'rejected') throw buffersResult.reason
    signal?.throwIfAborted()
  }
  return { ...instantiateViewerPreset(recipe, colorId, inside, finishes, buffersResult.value), recipeId }
}
