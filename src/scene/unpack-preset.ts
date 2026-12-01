import * as T from 'three'

const arrayTypes = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
}

interface AttributeRecord {
  offset: number
  length: number
  type: keyof typeof arrayTypes
  itemSize: number
  normalized: boolean
}
interface GeometryRecord {
  attributes: Record<string, number>
  index?: number
  groups?: T.BufferGeometry['groups']
  drawRange?: [number, number | null]
  bounds: number[]
  sphere: number[]
}
type MaterialRecord =
  | string
  | {
      finish: string
      name: string
      overrides: Partial<
        Pick<
          T.MeshPhysicalMaterial,
          'roughness' | 'metalness' | 'transmission' | 'emissiveIntensity' | 'side'
        >
      > & { color?: number[]; emissive?: number[] }
    }
interface SceneNode {
  name?: string
  position?: number[]
  quaternion?: number[]
  scale?: number[]
  visible?: false
  castShadow?: true
  receiveShadow?: true
  userData?: Record<string, unknown>
  geometry?: number
  material?: number | number[]
  children?: SceneNode[]
}
interface ScenePack {
  attributes: AttributeRecord[]
  geometries: GeometryRecord[]
  materials: MaterialRecord[]
  tree: SceneNode
}

/** Instantiate immutable, shared vertex buffers and the preset's own mutable materials. */
export function unpackPresetScene(
  bytes: ArrayBuffer,
  finishes: Map<string, T.MeshPhysicalMaterial>,
): T.Group {
  const header = new DataView(bytes)
  if (bytes.byteLength < 8 || header.getUint32(0) !== 0x48445031)
    throw new Error('Unsupported compiled scene format')
  const length = header.getUint32(4, true)
  const binaryStart = Math.ceil((8 + length) / 8) * 8
  if (binaryStart > bytes.byteLength) throw new Error('Incomplete compiled scene')
  const pack: ScenePack = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 8, length)))

  const attributes = pack.attributes.map((attr) => {
    const ArrayType = arrayTypes[attr.type]
    if (!ArrayType) throw new Error('Unsupported compiled vertex attribute: ' + attr.type)
    const array = new ArrayType(bytes, binaryStart + attr.offset, attr.length)
    return new T.BufferAttribute(array, attr.itemSize, attr.normalized)
  })
  const geometries = pack.geometries.map((record) => {
    const geometry = new T.BufferGeometry()
    for (const [key, index] of Object.entries(record.attributes))
      geometry.setAttribute(key, attributes[index])
    if (record.index !== undefined) geometry.setIndex(attributes[record.index])
    for (const group of record.groups ?? [])
      geometry.addGroup(group.start, group.count, group.materialIndex)
    if (record.drawRange)
      geometry.setDrawRange(record.drawRange[0], record.drawRange[1] ?? Infinity)
    geometry.boundingBox = new T.Box3(
      new T.Vector3().fromArray(record.bounds),
      new T.Vector3().fromArray(record.bounds, 3),
    )
    geometry.boundingSphere = new T.Sphere(
      new T.Vector3().fromArray(record.sphere),
      record.sphere[3],
    )
    return geometry
  })
  const materials = pack.materials.map((record) => {
    const finish = typeof record === 'string' ? record : record.finish
    const base = finishes.get(finish)
    if (!base) throw new Error('Unknown compiled finish: ' + finish)
    if (typeof record === 'string') return base
    const material = base.clone()
    material.name = record.name
    const { color, emissive, ...properties } = record.overrides
    Object.assign(material, properties)
    if (color) material.color.fromArray(color)
    if (emissive) material.emissive.fromArray(emissive)
    return material
  })

  function instantiate(data: SceneNode): T.Group | T.Mesh {
    const node =
      data.geometry === undefined
        ? new T.Group()
        : new T.Mesh(
            geometries[data.geometry],
            Array.isArray(data.material)
              ? data.material.map((id) => materials[id])
              : materials[data.material!],
          )
    if (data.name) node.name = data.name
    if (data.position) node.position.fromArray(data.position)
    if (data.quaternion) node.quaternion.fromArray(data.quaternion)
    if (data.scale) node.scale.fromArray(data.scale)
    if (data.userData) node.userData = data.userData
    node.visible = data.visible !== false
    node.castShadow = !!data.castShadow
    node.receiveShadow = !!data.receiveShadow
    for (const child of data.children ?? []) node.add(instantiate(child))
    return node
  }
  const root = instantiate(pack.tree)
  if (!(root instanceof T.Group)) throw new Error('Compiled scene root must be a group')
  root.updateMatrixWorld(true)
  return root
}
