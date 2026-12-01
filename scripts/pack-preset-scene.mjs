import { createHash } from 'node:crypto'

const align = (n) => Math.ceil(n / 8) * 8

// These are the physical material properties customized by component factories.
// Texture maps belong to the referenced finish and are served independently.
const physicalProperties = [
  'color',
  'emissive',
  'emissiveIntensity',
  'metalness',
  'roughness',
  'transmission',
  'side',
]

/** Bake the actual mesh buffers, including edited UVs and topology, without replaying geometry constructors. */
export function packPresetScene(root) {
  const attributes = [],
    geometries = [],
    materialInstances = [],
    chunks = []
  const attributeIds = new Map(),
    geometryIds = new Map(),
    materialIds = new Map(),
    baseMaterials = new Map()
  let offset = 0

  function recordAttribute(attribute) {
    if (!attribute.isBufferAttribute || attribute.isInterleavedBufferAttribute)
      throw new Error('Preset geometry requires standalone buffer attributes')
    const array = attribute.array
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength)
    const type = array.constructor.name
    const hash = createHash('sha256').update(bytes).digest('hex')
    const key = [type, attribute.itemSize, attribute.normalized, hash].join(':')
    if (attributeIds.has(key)) return attributeIds.get(key)
    const aligned = align(offset)
    if (aligned > offset) chunks.push(Buffer.alloc(aligned - offset))
    chunks.push(bytes)
    const id =
      attributes.push({
        offset: aligned,
        length: array.length,
        type,
        itemSize: attribute.itemSize,
        normalized: attribute.normalized,
      }) - 1
    offset = aligned + bytes.length
    attributeIds.set(key, id)
    return id
  }

  function recordGeometry(geometry) {
    const data = {
      attributes: Object.fromEntries(
        Object.entries(geometry.attributes).map(([key, attr]) => [key, recordAttribute(attr)]),
      ),
      index: geometry.index ? recordAttribute(geometry.index) : undefined,
      groups: geometry.groups.length ? geometry.groups : undefined,
      drawRange:
        geometry.drawRange.start || Number.isFinite(geometry.drawRange.count)
          ? [geometry.drawRange.start, geometry.drawRange.count]
          : undefined,
    }
    const key = JSON.stringify(data)
    if (geometryIds.has(key)) return geometryIds.get(key)
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    const id =
      geometries.push({
        ...data,
        bounds: [...geometry.boundingBox.min.toArray(), ...geometry.boundingBox.max.toArray()],
        sphere: [...geometry.boundingSphere.center.toArray(), geometry.boundingSphere.radius],
      }) - 1
    geometryIds.set(key, id)
    return id
  }

  function recordMaterial(material, mesh) {
    const finish = material.userData.materialId
    if (!material.isMeshPhysicalMaterial || !finish)
      throw new Error('Missing physical finish on ' + mesh.name)
    if (!baseMaterials.has(finish) && material.name === finish && !mesh.userData.fixtureDiffuser)
      baseMaterials.set(finish, material)
    if (materialIds.has(material)) return materialIds.get(material)
    const id = materialInstances.push(material) - 1
    materialIds.set(material, id)
    return id
  }

  function recordNode(node) {
    if (!node.isGroup && !node.isMesh) throw new Error('Unsupported preset node: ' + node.type)
    const data = {
      name: node.name || undefined,
      userData: Object.keys(node.userData).length ? node.userData : undefined,
      position: node.position.lengthSq() ? node.position.toArray() : undefined,
      quaternion:
        node.quaternion.w === 1 && !node.quaternion.x && !node.quaternion.y && !node.quaternion.z
          ? undefined
          : node.quaternion.toArray(),
      scale:
        node.scale.x === 1 && node.scale.y === 1 && node.scale.z === 1
          ? undefined
          : node.scale.toArray(),
      visible: node.visible ? undefined : false,
      castShadow: node.castShadow || undefined,
      receiveShadow: node.receiveShadow || undefined,
      children: node.children.length ? node.children.map(recordNode) : undefined,
    }
    if (node.isMesh) {
      data.geometry = recordGeometry(node.geometry)
      data.material = Array.isArray(node.material)
        ? node.material.map((m) => recordMaterial(m, node))
        : recordMaterial(node.material, node)
    }
    return data
  }

  const tree = recordNode(root)
  const materials = materialInstances.map((material) => {
    const finish = material.userData.materialId
    const base = baseMaterials.get(finish)
    if (material === base) return finish
    const overrides = {}
    for (const key of physicalProperties) {
      const value = material[key],
        original = base?.[key]
      if (value?.isColor) {
        if (!original || !value.equals(original)) overrides[key] = value.toArray()
      } else if (value !== original) overrides[key] = value
    }
    // One record per distinct instance. Two identically coloured diffusers must
    // still be switchable independently, while the lenses in one track share it.
    return { finish, name: material.name, overrides }
  })

  const manifest = Buffer.from(JSON.stringify({ attributes, geometries, materials, tree }))
  const header = Buffer.alloc(align(8 + manifest.length))
  header.write('HDP1', 0, 'ascii')
  header.writeUInt32LE(manifest.length, 4)
  manifest.copy(header, 8)
  return Buffer.concat([header, ...chunks])
}
