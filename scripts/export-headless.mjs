/** Browser-free export of the same canonical geometry and procedural texture pixels. */
import { renderNotice } from '../src/scene/provenance.ts'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { readFile, writeFile, mkdir, copyFile, constants } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { png } from './rgba-png.mjs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import {
  buildCanonical,
  applyVisibility,
  geometryManifest,
  visibleEntities,
  disposeTree,
} from '../src/scene/canonical.ts'
import { presets, fitOrthographic, safeIndoorCamera } from '../src/scene/cameras.ts'
import { prepareWalkthroughApartment } from '../src/scene/walking-space.ts'
import { lightingSpecs, resolveLighting, updateEmitters } from '../src/scene/lighting.ts'
import { patternKey, proceduralPixels } from '../src/scene/materials.ts'
import { parseApartment } from '../src/domain/schema.ts'
import { projectRoot } from './blender-runtime.mjs'
import { validateBundle } from './render-bundle.mjs'

async function embedSurfaces(buffer, materials) {
  const source = Buffer.from(buffer),
    jsonSize = source.readUInt32LE(12)
  const gltf = JSON.parse(source.subarray(20, 20 + jsonSize).toString())
  const chunks = [source.subarray(28 + jsonSize)]
  let binaryLength = chunks[0].length
  const views = new Map()
  gltf.images ??= []
  gltf.textures ??= []
  gltf.samplers ??= []
  const sampler =
    gltf.samplers.push({ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }) - 1
  const imageTexture = (bytes, name, mimeType) => {
    const digest = createHash('sha256').update(bytes).digest('hex')
    let view = views.get(digest)
    if (view === undefined) {
      const padding = (4 - binaryLength % 4) % 4
      chunks.push(Buffer.alloc(padding), bytes)
      const byteOffset = binaryLength + padding
      view = gltf.bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.length }) - 1
      views.set(digest, view)
      binaryLength = byteOffset + bytes.length
    }
    const image = gltf.images.push({ bufferView: view, mimeType, name }) - 1
    return gltf.textures.push({ source: image, sampler }) - 1
  }
  const swatches = new Map()
  function surfaceTexture(definition, channel, suffix) {
    if (!definition.surface || definition.surface === 'plain') return null
    const key = patternKey(definition) + ':' + channel
    let bytes = swatches.get(key)
    if (!bytes) {
      const pixels = proceduralPixels(definition)
      let data = pixels[channel]
      if (channel === 'rough') {
        data = new Uint8ClampedArray(data)
        // glTF stores roughness in G and multiplies metalness by B.
        for (let i = 0; i < data.length; i += 4) {
          data[i] = 255
          data[i + 2] = 255
        }
      }
      bytes = png(data, pixels.size)
      swatches.set(key, bytes)
    }
    return imageTexture(bytes, definition.id + suffix, 'image/png')
  }
  const fileTexture = async (url, name) => {
    if (!/^\/textures\/[^?]+\.(png|jpe?g)$/i.test(url) || url.includes('..'))
      throw new Error(`Unsupported local texture: ${url}`)
    let bytes
    try { bytes = await readFile(path.join(projectRoot, 'public', url)) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      console.warn(`Local texture unavailable; using the generated or base material: ${url}`)
      return null
    }
    return imageTexture(bytes, name, /\.png$/i.test(url) ? 'image/png' : 'image/jpeg')
  }
  for (const definition of materials) {
    const photo = definition.texture ? await fileTexture(definition.texture, definition.id + '-photo') : null
    const suppliedNormal = definition.normalTexture ? await fileTexture(definition.normalTexture, definition.id + '-normal') : null
    const color = photo ?? surfaceTexture(definition, 'colors', '-color')
    const normal = suppliedNormal ?? surfaceTexture(definition, 'normals', '-normal')
    const fallback = {
      ...(definition.texture && photo === null ? { color: definition.texture } : {}),
      ...(definition.normalTexture && suppliedNormal === null ? { normal: definition.normalTexture } : {}),
    }
    const roughness = surfaceTexture(definition, 'rough', '-roughness')
    for (const material of gltf.materials)
      if (material.name === definition.id) {
        if (color !== null) material.pbrMetallicRoughness.baseColorTexture = { index: color }
        if (roughness !== null) material.pbrMetallicRoughness.metallicRoughnessTexture = { index: roughness }
        if (normal !== null) material.normalTexture = { index: normal, scale: 0.4 }
        if (Object.keys(fallback).length) material.extras = { ...material.extras, textureFallback: fallback }
      }
  }
  gltf.buffers[0].byteLength = binaryLength
  const padding = (4 - binaryLength % 4) % 4
  chunks.push(Buffer.alloc(padding))
  binaryLength += padding
  let json = Buffer.from(JSON.stringify(gltf))
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 32)])
  const header = Buffer.alloc(20)
  header.writeUInt32LE(0x46546c67, 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(28 + json.length + binaryLength, 8)
  header.writeUInt32LE(json.length, 12)
  header.writeUInt32LE(0x4e4f534a, 16)
  const binaryHeader = Buffer.alloc(8)
  binaryHeader.writeUInt32LE(binaryLength, 0)
  binaryHeader.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, json, binaryHeader, ...chunks])
}
// Node supplies Blob but no FileReader. GLTFExporter uses it twice per binary export.
class BlobReader {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then(buffer => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

let activeBinaryExports = 0
async function exportBinaryGeometry(root) {
  globalThis.FileReader ??= BlobReader
  activeBinaryExports++
  try {
    return await new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: false })
  } finally {
    activeBinaryExports--
    if (!activeBinaryExports && globalThis.FileReader === BlobReader) delete globalThis.FileReader
  }
}

/**
 * Compile one geometry, material and lighting state. All indoor shots share
 * the full apartment, so another room or eye point needs only new metadata.
 * @param {{input?: string, snapshot?: {model: import('../src/domain/schema.ts').Apartment, root: import('three').Group, bounds: ReturnType<typeof geometryManifest>}, model?: import('../src/domain/schema.ts').Apartment, view?: string, lighting?: string, room?: string}} [options]
 */
export async function compileHeadlessScene({ input, model, snapshot, view = 'dollhouse', lighting = 'day', room = 'all' } = {}) {
  if (!['dollhouse', 'interior', 'plan', 'free', 'ceiling', 'electrical'].includes(view)) throw new Error('Unknown view')
  if (!['day', 'clean', 'evening'].includes(lighting)) throw new Error('Unknown lighting')
  const source = snapshot?.model ?? parseApartment(model ?? JSON.parse(await readFile(input ?? path.join(projectRoot, 'src/data/apartment.json'), 'utf8')))
  function checkRoom(id) {
    if (id !== 'all' && !source.rooms.some(r => r.id === id && r.polygon)) throw new Error('Unknown room')
  }
  checkRoom(room)
  const a = !snapshot && view === 'interior' ? prepareWalkthroughApartment(source) : source
  const root = snapshot?.root ?? await buildCanonical(a)
  try {
    applyVisibility(root, a, room, view, false)
    const lightingRoom = view === 'interior' ? 'all' : room
    const lightingSchedule = snapshot && view === 'interior'
      ? resolveLighting(a, lightingRoom, lighting, { windows: lighting === 'day', sources: {} })
      : undefined
    const specs = lightingSchedule?.fixtures ?? lightingSpecs(a, lightingRoom, lighting)
    updateEmitters(root, a, specs)
    const raw = await exportBinaryGeometry(root)
    const glb = await embedSurfaces(raw, a.materials)
    const common = {
      schemaVersion: 1, units: 'm', sourceUnits: 'mm', sourceRevision: a.revision,
      sourceHash: createHash('sha256').update(JSON.stringify(a)).digest('hex'),
      sourceApartment: a,
      visibleEntityIds: visibleEntities(root),
      lightingPreset: lighting, lights: specs, photorealLights: lightingSchedule?.fixtures ?? lightingSpecs(a, 'all', 'clean'),
      ...(lightingSchedule ? { lightingSchedule } : {}),
      materials: a.materials, geometry: snapshot?.bounds ?? geometryManifest(root),
      exportedAt: new Date().toISOString(), exporter: 'canonical-headless',
      roundTrip: { passed: false, status: 'Blender import validation required before rendering' },
    }
    function shotMetadata(shotRoom = room, camera, conceptLighting) {
      checkRoom(shotRoom)
      if (view !== 'interior' && shotRoom !== room) throw new Error('Different room visibility requires a separate compiled scene.')
      if (camera && (view !== 'interior' ||
          ![camera.position, camera.target].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)) ||
          (camera.fov !== undefined && (!Number.isFinite(camera.fov) || camera.fov < 20 || camera.fov > 120))))
        throw new Error('An interior camera requires finite 3D position/target in meters and a valid field of view.')
      if (conceptLighting && (conceptLighting.roomId !== shotRoom || shotRoom === 'bathroom' ||
          !/^[a-z][a-z0-9-]{0,39}$/.test(conceptLighting.style))) throw new Error('Invalid concept lighting scope')
      const cameraRoom = view === 'interior' && shotRoom === 'all'
        ? (a.rooms.find(r => r.id === 'hall' && r.polygon) ?? a.rooms.find(r => r.polygon))?.id
        : shotRoom
      const cameraPresets = presets(root, cameraRoom)
      if (camera) cameraPresets.interior = { ...cameraPresets.interior, ...camera }
      if (view === 'interior') cameraPresets.interior = safeIndoorCamera(cameraPresets.interior, a, root, cameraRoom)
      return { ...common, roomId: shotRoom, camera: fitOrthographic(cameraPresets[view], root, 16 / 9), cameraPresets,
        ...(conceptLighting ? { conceptLighting } : {}),
        renderNotice: conceptLighting ? [
          `${conceptLighting.label ?? source.generation?.label ?? conceptLighting.style} · концепция интерьера`,
          'Контур по исходному плану · нужен обмер · в проект не внесено',
        ] : renderNotice(a, shotRoom),
      }
    }
    // Validate the embedded bundle once. Shot changes cannot modify its bytes.
    validateBundle(glb, shotMetadata(room))
    return { glb, shotMetadata, dispose: () => disposeTree(root) }
  } catch (error) {
    disposeTree(root)
    throw error
  }
}

export async function writeHeadlessShot(compiled, output, room, camera, conceptLighting, sharedSceneFile) {
  const metadata = compiled.shotMetadata(room, camera, conceptLighting)
  const sceneFile = path.join(output, 'scene.glb'), metadataFile = path.join(output, 'scene.metadata.json')
  await mkdir(output, { recursive: true })
  if (sharedSceneFile) await copyFile(sharedSceneFile, sceneFile, constants.COPYFILE_FICLONE)
  else await writeFile(sceneFile, compiled.glb)
  await writeFile(metadataFile, JSON.stringify(metadata, null, 2))
  await writeFile(path.join(output, 'apartment.json'), JSON.stringify(metadata.sourceApartment, null, 2))
  return { sceneFile, metadataFile, output, parts: metadata.geometry.length }
}

/** @param {{input?: string, snapshot?: {model: import('../src/domain/schema.ts').Apartment, root: import('three').Group, bounds: ReturnType<typeof geometryManifest>}, model?: import('../src/domain/schema.ts').Apartment, output?: string, view?: string, lighting?: string, room?: string, conceptLighting?: {roomId: string, style: string, label?: string, roomIds?: string[]}, camera?: {position: number[], target: number[], fov?: number}}} [options] */
export async function exportHeadlessScene({ output = path.join(projectRoot, 'exports/latest'), room = 'all', camera, conceptLighting, ...options } = {}) {
  const compiled = await compileHeadlessScene({ ...options, room })
  try {
    return await writeHeadlessShot(compiled, output, room, camera, conceptLighting)
  } finally {
    compiled.dispose()
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2),
    get = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined)
  exportHeadlessScene({
    input: get('--input'),
    output: get('--output'),
    view: get('--view'),
    lighting: get('--lighting'),
    room: get('--room'),
  })
    .then((r) => console.log(`Exported ${r.parts} canonical mesh parts to ${r.output}`))
    .catch((e) => {
      console.error(e)
      process.exitCode = 1
    })
}
