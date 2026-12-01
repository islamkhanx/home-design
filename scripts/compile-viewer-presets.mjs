import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync, gunzipSync } from 'node:zlib'
import { Group } from 'three'
import { parseApartment } from '../src/domain/schema.ts'
import { applyDesignStudy, DESIGN_VARIANTS } from '../src/domain/design-variants.ts'
import { applyKitchenLivingWallColor, kitchenLivingWallColors } from '../src/domain/kitchen-living-wall-colors.ts'
import { canonicalEntities, geometryManifest, disposeTree } from '../src/scene/canonical.ts'
import { materialFromDefinition } from '../src/scene/material-definition.ts'
import { applyPresetMaterialMetadata } from '../src/scene/preset-materials.ts'
import { instantiateViewerPreset } from '../src/scene/instantiate-preset.ts'
import { presetModel } from '../src/scene/preset-recipe.ts'
import { prepareWalkthroughApartment } from '../src/scene/walking-space.ts'
import { compilePresetMaterials } from './compile-preset-materials.mjs'
import { packPresetScene } from './pack-preset-scene.mjs'
import { projectRoot } from './blender-runtime.mjs'

export const presetDirectory = path.join(projectRoot, '.artifacts/viewer-presets')
const catalogPath = path.join(presetDirectory, 'catalog.json')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
async function atomicWrite(file, bytes) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, bytes)
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
}

async function inputFingerprint() {
  const sources = [
    'package-lock.json', 'scripts/compile-viewer-presets.mjs', 'scripts/pack-preset-scene.mjs',
    'scripts/compile-preset-materials.mjs', 'scripts/rgba-png.mjs', 'src/review/home-profile.ts',
  ]
  for (const dir of ['src/domain', 'src/scene', 'src/data', 'public/textures']) {
    const files = await readdir(path.join(projectRoot, dir), { recursive: true, withFileTypes: true })
    for (const file of files) if (file.isFile()) {
      sources.push(path.relative(projectRoot, path.join(file.parentPath, file.name)))
    }
  }
  const hash = createHash('sha256')
  for (const file of sources.sort()) hash.update(file).update('\0').update(digest(await readFile(path.join(projectRoot, file))))
  return hash.digest('hex')
}

function partMaterials(root) {
  const result = new Map()
  root.traverse(node => {
    if (node.isMesh) result.set(node.userData.partId, Array.isArray(node.material)
      ? node.material.map(m => m.name) : node.material.name)
  })
  return result
}

async function compileStudy(source, writeAsset) {
  const maps = await compilePresetMaterials(source.materials, writeAsset)
  const materials = new Map(source.materials.map(def => {
    const m = materialFromDefinition(def)
    applyPresetMaterialMetadata(m, maps[def.id] ?? {}, def)
    return [def.id, m]
  }))
  const root = canonicalEntities(source, materials)
  const staged = prepareWalkthroughApartment(source)
  const changedDoors = staged.objects.filter((e, i) => !same(e, source.objects[i]))
  const doorIds = new Set(changedDoors.map(e => e.id))
  const open = canonicalEntities(staged, materials, changedDoors)
  const original = partMaterials(root)
  const paints = {}
  for (const color of kitchenLivingWallColors) {
    const painted = applyKitchenLivingWallColor(source, color)
    const finish = painted.materials.find(m => m.id === 'kitchen-living-wall-' + color.id)
    const changes = painted.objects.filter((e, i) => !same(e, source.objects[i]))
    const palette = new Map(materials).set(finish.id, materialFromDefinition(finish))
    const affected = canonicalEntities(painted, palette, changes)
    const bindings = {}
    for (const [part, names] of partMaterials(affected)) {
      if (!original.has(part)) throw new Error('Paint changed preset topology: ' + part)
      if (!same(names, original.get(part))) bindings[part] = names
    }
    paints[color.id] = { finish, objects: Object.fromEntries(changes.map(e => [e.id, e])), bindings }
    disposeTree(affected)
  }
  const fixedBounds = [], byRoom = new Map(), closed = new Group()
  const bounds = geometryManifest(root)
  for (const part of bounds) if (!doorIds.has(part.entityId)) fixedBounds.push(part)
  // Room-sized packs let every study point to the very same bathroom or door geometry.
  for (const group of [...root.children]) {
    if (doorIds.has(group.userData.entityId)) closed.add(group)
    else {
      const key = group.userData.roomId
      if (!byRoom.has(key)) byRoom.set(key, new Group())
      byRoom.get(key).add(group)
    }
  }
  const saveMesh = group => writeAsset(gzipSync(packPresetScene(group)), 'mesh.gz')
  const rooms = await Promise.all([...byRoom.values()].map(saveMesh))
  const poses = {
    inside: { mesh: await saveMesh(open), bounds: geometryManifest(open) },
    outside: { mesh: await saveMesh(closed), bounds: bounds.filter(p => doorIds.has(p.entityId)) },
  }
  const recipe = { source, materials: maps, paints, rootData: root.userData, rooms, fixedBounds, poses,
    openDoors: Object.fromEntries(changedDoors.map(e => [e.id, e])) }
  for (const group of [open, closed, ...byRoom.values()]) disposeTree(group)
  return writeAsset(gzipSync(Buffer.from(JSON.stringify(recipe))), 'json.gz')
}

async function compileCatalog() {
  await mkdir(presetDirectory, { recursive: true })
  const fingerprint = await inputFingerprint()
  try {
    const previous = JSON.parse(await readFile(catalogPath, 'utf8'))
    const available = new Set(await readdir(presetDirectory))
    if (previous.fingerprint === fingerprint && previous.assets.every(id => available.has(id))) return previous
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  const source = parseApartment(JSON.parse(await readFile(path.join(projectRoot, 'src/data/apartment.json'), 'utf8')))
  const studies = {}
  const assets = new Set()
  async function writeAsset(bytes, extension) {
    const filename = digest(bytes) + '.' + extension
    if (!assets.has(filename)) {
      assets.add(filename)
      await atomicWrite(path.join(presetDirectory, filename), bytes)
    }
    return filename
  }
  for (const study of DESIGN_VARIANTS.filter(v => v.id === 'current' || v.category === 'concept')) {
    studies[study.id] = await compileStudy(applyDesignStudy(source, study.id), writeAsset)
  }
  const catalog = { version: 1, fingerprint, studies, assets: [...assets].sort() }
  await atomicWrite(catalogPath, JSON.stringify(catalog))
  return catalog
}

let compiling
export function ensureViewerPresets() {
  compiling ??= compileCatalog().finally(() => { compiling = undefined })
  return compiling
}

export async function readPresetRecipe(studyId, expectedRecipe) {
  const catalog = await ensureViewerPresets()
  if (!Object.hasOwn(catalog.studies, studyId)) throw new Error('Unknown design preset')
  const name = catalog.studies[studyId]
  if (expectedRecipe && expectedRecipe !== name) throw new Error('Пресет обновился. Перезагрузите страницу перед рендером.')
  return JSON.parse(gunzipSync(await readFile(path.join(presetDirectory, name))).toString())
}

/** Read the same compiled snapshot the requesting browser displayed. */
export async function readPresetModel(studyId, colorId, inside, expectedRecipe) {
  return presetModel(await readPresetRecipe(studyId, expectedRecipe), colorId, inside)
}

export async function readPresetScene(studyId, colorId, inside, expectedRecipe) {
  const recipe = await readPresetRecipe(studyId, expectedRecipe)
  const pose = inside ? recipe.poses.inside : recipe.poses.outside
  const packs = await Promise.all([...recipe.rooms, pose.mesh].map(async name => {
    const bytes = gunzipSync(await readFile(path.join(presetDirectory, name)))
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  }))
  const defs = new Map(recipe.source.materials.map(def => [def.id, def]))
  for (const { finish } of Object.values(recipe.paints)) defs.set(finish.id, finish)
  const materials = new Map([...defs].map(([id, def]) => {
    const material = materialFromDefinition(def)
    applyPresetMaterialMetadata(material, recipe.materials[id] ?? {}, def)
    return [id, material]
  }))
  return instantiateViewerPreset(recipe, colorId, inside, materials, packs)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const catalog = await ensureViewerPresets()
  console.log('Compiled viewer catalog ready (' + Object.keys(catalog.studies).length + ' studies, ' + catalog.assets.length + ' assets)')
}
