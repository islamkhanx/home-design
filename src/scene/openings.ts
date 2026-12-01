import { Quaternion, Vector3 } from 'three'
import type { Object3D } from 'three/src/core/Object3D.js'

/** Attached to the pivot group. Rotation is in radians, translation in metres.
 * Both use the group's local axis. Initial is the pose already baked into its transform.
 */
export interface OpeningSpec {
  id: string
  label: string
  kind: 'rotation' | 'translation'
  axis: 'x' | 'y' | 'z'
  amount: number
  initial?: number
}

export interface OpeningInfo {
  id: string
  label: string
  entityId: string
  roomId: string
  /** Target state while moving, so a second click immediately reverses direction. */
  open: boolean
}

interface Opening {
  spec: OpeningSpec
  info: OpeningInfo
  pivot: Object3D
  position: Vector3
  quaternion: Quaternion
  axis: Vector3
  initial: number
  progress: number
  start: number
  end: number
  elapsed: number
}

const secondsForFullTravel = .42

/** Bind once per loaded scene. Mesh buffers, authored tags and apartment data stay immutable. */
export function createOpeningController(root: Object3D, overrides: Readonly<Record<string, boolean>> = {}) {
  const byId = new Map<string, Opening>()
  const byPivot = new WeakMap<Object3D, OpeningInfo>()
  const moving = new Set<Opening>()
  const targets = new Map<string, boolean>()
  const rotation = new Quaternion()

  root.traverse(pivot => {
    const spec: OpeningSpec | undefined = pivot.userData.opening
    if (!spec) return
    if (byId.has(spec.id)) throw new Error('Duplicate opening ID: ' + spec.id)
    let owner: Object3D | null = pivot
    while (owner && !owner.userData.entityId) owner = owner.parent
    if (!owner) throw new Error('Opening has no owning entity: ' + spec.id)
    const initial = spec.initial ?? 0
    const info: OpeningInfo = {
      id: spec.id, label: spec.label, entityId: owner.userData.entityId,
      roomId: owner.userData.roomId, open: initial > 0,
    }
    const axis = new Vector3().setComponent({ x: 0, y: 1, z: 2 }[spec.axis], 1)
    if (spec.kind === 'translation') axis.applyQuaternion(pivot.quaternion)
    byPivot.set(pivot, info)
    byId.set(spec.id, {
      spec, info, pivot, position: pivot.position.clone(), quaternion: pivot.quaternion.clone(),
      axis, initial, progress: initial, start: initial, end: initial, elapsed: 0,
    })
  })

  function pose(leaf: Opening, progress: number) {
    if (progress === leaf.progress) return
    leaf.progress = progress
    const offset = (progress - leaf.initial) * leaf.spec.amount
    if (leaf.spec.kind === 'rotation') {
      leaf.pivot.quaternion.copy(leaf.quaternion)
      if (offset) leaf.pivot.quaternion.multiply(rotation.setFromAxisAngle(leaf.axis, offset))
    } else {
      leaf.pivot.position.copy(leaf.position).addScaledVector(leaf.axis, offset)
    }
    // Picking, walking collisions and snapshots may run before the next rendered frame.
    leaf.pivot.updateWorldMatrix(true, true)
  }

  function set(id: string, open: boolean, instant = false) {
    const leaf = byId.get(id)
    if (!leaf) return undefined
    const end = open ? 1 : 0
    targets.set(id, open)
    leaf.info.open = open
    if (!instant && moving.has(leaf) && end === leaf.end) return open
    leaf.start = leaf.progress
    leaf.end = end
    leaf.elapsed = 0
    if (instant || leaf.start === end) {
      moving.delete(leaf)
      pose(leaf, end)
    } else {
      moving.add(leaf)
    }
    return open
  }

  /** Bound the distance between collision checks even if a whole animation fits in one frame. */
  function move(leaf: Opening, progress: number, allowPose?: (openingId: string) => boolean) {
    if (!allowPose) {
      pose(leaf, progress)
      return true
    }
    const start = leaf.progress
    const maxStep = leaf.spec.kind === 'rotation' ? Math.PI / 90 : .035
    const steps = Math.ceil(Math.abs((progress - start) * leaf.spec.amount) / maxStep)
    for (let step = 1; step <= steps; step++) {
      const safe = leaf.progress
      pose(leaf, step === steps ? progress : start + (progress - start) * step / steps)
      if (!allowPose(leaf.spec.id)) {
        pose(leaf, safe)
        allowPose(leaf.spec.id)
        set(leaf.spec.id, !leaf.info.open)
        return false
      }
    }
    return true
  }

  for (const [id, open] of Object.entries(overrides)) set(id, open, true)

  return {
    openings: Array.from(byId.values(), leaf => leaf.info),
    get: (id: string) => byId.get(id)?.info,
    fromObject(object: Object3D | null | undefined) {
      for (let node = object; node; node = node.parent) {
        const info = byPivot.get(node)
        if (info) return info
      }
      return undefined
    },
    set,
    toggle(id: string) {
      const leaf = byId.get(id)
      return leaf && set(id, !leaf.info.open)
    },
    get moving() { return moving.size > 0 },
    advance(deltaSeconds: number, allowPose?: (openingId: string) => boolean) {
      if (!moving.size || !Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return false
      for (const leaf of moving) {
        leaf.elapsed += deltaSeconds
        const duration = secondsForFullTravel * Math.abs(leaf.end - leaf.start)
        const t = Math.min(1, leaf.elapsed / duration)
        const eased = t * t * (3 - 2 * t)
        const progress = t === 1 ? leaf.end : leaf.start + (leaf.end - leaf.start) * eased
        if (move(leaf, progress, allowPose) && t === 1) moving.delete(leaf)
      }
      return true
    },
    /** Explicit choices persist across presets even if the new authored door pose differs. */
    overrides: (): Record<string, boolean> => Object.fromEntries(targets),
    /** Actual pose on this frame (including partially opened leaves), for photo exports. */
    snapshot(): Record<string, number> {
      const poses: Record<string, number> = Object.create(null)
      for (const [id, leaf] of byId) if (leaf.progress !== leaf.initial) poses[id] = leaf.progress
      return { ...poses }
    },
    restore(snapshot: Readonly<Record<string, number>>, strict = true) {
      // Validate before mutating any node, so a bad render request cannot partially apply.
      for (const [id, value] of Object.entries(snapshot)) {
        if (strict && !byId.has(id)) throw new Error('Unknown opening ID: ' + id)
        if (!Number.isFinite(value) || value < 0 || value > 1)
          throw new Error('Opening progress outside [0,1]: ' + id)
      }
      moving.clear()
      targets.clear()
      for (const [id, leaf] of byId) {
        const value = Object.hasOwn(snapshot, id) ? snapshot[id] : leaf.initial
        pose(leaf, value)
        leaf.info.open = value > 0
        if (value !== leaf.initial) targets.set(id, leaf.info.open)
      }
    },
  }
}

export type OpeningController = ReturnType<typeof createOpeningController>
