<script setup lang="ts">
import { onMounted, onBeforeUnmount, watch, ref, nextTick } from 'vue'
import { useTresContext, useLoop } from '@tresjs/core'
import { OrbitControls } from '@tresjs/cientos'
import * as T from 'three'
import type { Object3D } from 'three/src/core/Object3D.js'
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import type { Apartment } from '../domain/schema.ts'
import { pointInPolygon } from '../domain/math.ts'
import {
  applyVisibility,
  disposeTree,
  geometryManifest,
} from '../scene/canonical.ts'
import { loadViewerPreset, repaintViewerPreset } from '../scene/viewer-presets.ts'
import type { ViewMode } from '../scene/canonical.ts'
import { makeCamera, presets, snapshotCamera, fitOrthographic, visibleBounds } from '../scene/cameras.ts'
import { bindIndoorControls } from '../scene/indoor-controls.ts'
import { createOpeningController, type OpeningInfo } from '../scene/openings.ts'
import { bindOpeningInput, openingAt } from '../scene/opening-input.ts'
import { walkingSpace, safeWalkingStart } from '../scene/walking-space.ts'
import { exteriorWindowIds, invalidateCachedShadows, makeInteriorLighting, makeLighting, presentationLightSpecs, resolveLighting, updateEmitters } from '../scene/lighting.ts'
import type { LightingControls, LightingPreset } from '../scene/lighting.ts'
import { updateWindowAppearance } from '../scene/window-appearance.ts'
import { makeAnnotations, makeElectricalAnnotations } from '../scene/annotations.ts'
import { renderNotice, screenshotWithNotice } from '../scene/provenance.ts'
import { createPresentation, makeMirrors, disposeMirrors } from '../scene/presentation.ts'
const props = defineProps<{
  model: Apartment
  studyId: string
  colorId: string
  customModel: boolean
  mode: ViewMode
  room: string
  dimensions: boolean
  cutaway: boolean
  showCeilings: boolean
  lighting: LightingPreset
  lightingControls?: LightingControls
}>()
const emit = defineEmits<{
  ready: [model: Apartment, studyId: string, colorId: string]
  busy: []
  error: [message: string]
  openings: [state: { items: OpeningInfo[]; focusedId: string | null; blockedId?: string }]
}>()
const ctx = useTresContext(),
  target = ref<[number, number, number]>([0.9, 1, 1.2]),
  cameraKey = ref(0)
type SceneSnapshot = {
  base: Apartment
  studyId: string
  colorId: string
  custom: boolean
  recipeId?: string
  bounds?: ReturnType<typeof geometryManifest>
  model: Apartment
  root: T.Group
  openings: ReturnType<typeof createOpeningController>
  surfaces: T.Mesh[]
  openingRooms: Map<string, Set<string>>
  space: ReturnType<typeof walkingSpace> | null
}
let active: SceneSnapshot | undefined,
  previous: SceneSnapshot | undefined,
  lights: T.Group | null = null,
  annotations: T.Group | null = null,
  currentCamera: T.PerspectiveCamera | T.OrthographicCamera | null = null
let post: ReturnType<typeof createPresentation> | undefined
let mirrors: T.Group | null = null
let releaseIndoorControls: (() => void) | undefined
let releaseOpeningInput: (() => void) | undefined
const choices = new WeakMap<Apartment, Map<string, Record<string, boolean>>>()
let aim: { x: number; y: number } | null = null
let queuedPick = 0, lastMotionTime = 0
let lastFocused: string | null = null, lastRoom: string | undefined
const interactive = () => ['interior', 'dollhouse', 'free'].includes(props.mode)
function openingRooms(model: Apartment) {
  const rooms = new Map<string, Set<string>>()
  for (const e of model.objects) {
    const sides = new Set([e.roomId, ...(e.sharedWith ?? [])])
    if (e.kind === 'Door' && e.attach) {
      const wall = model.objects.find(o => o.id === e.attach!.wallId)
      if (wall) for (const id of [wall.roomId, ...(wall.sharedWith ?? [])]) sides.add(id)
    }
    rooms.set(e.id, sides)
  }
  return rooms
}
function roomAtEye() {
  if (props.mode !== 'interior' || !currentCamera || !active) return props.room
  const { x, z } = currentCamera.position
  return active.model.rooms.find(r => r.polygon && pointInPolygon([1000 * x, 1000 * z], r.polygon))?.id ?? props.room
}
function pick(point: typeof aim) {
  if (!active || !currentCamera || !interactive() || building) return
  const ndc = point ?? (props.mode === 'interior' ? { x: 0, y: 0 } : null)
  if (ndc) return openingAt(currentCamera, active.surfaces, ndc, active.openings.fromObject)
}
function publishOpenings(force = false, blockedId?: string) {
  const focusedId = pick(aim)?.id ?? null
  const room = roomAtEye()
  if (!force && focusedId === lastFocused && room === lastRoom) return
  lastFocused = focusedId
  lastRoom = room
  const scene = active
  const visibleOwners = new Set(scene?.root.children.filter(g => g.visible).map(g => g.userData.entityId))
  const items = scene && interactive() ? scene.openings.openings
    .filter(o => visibleOwners.has(o.entityId) && (o.id === focusedId || room === 'all' || scene.openingRooms.get(o.entityId)?.has(room)))
    .map(o => ({ ...o })) : []
  const canvas = (ctx.renderer.instance as T.WebGLRenderer).domElement
  canvas.toggleAttribute('data-opening-target', !!focusedId && !!aim)
  emit('openings', { items, focusedId, blockedId })
}
function queuePick() {
  if (!queuedPick) queuedPick = requestAnimationFrame(() => {
    queuedPick = 0
    if (alive) publishOpenings()
  })
}
function rememberOpenings(scene: SceneSnapshot) {
  let studies = choices.get(scene.base)
  if (!studies) choices.set(scene.base, studies = new Map())
  studies.set(scene.studyId, scene.openings.overrides())
}
function toggleOpening(id: string) {
  if (!active || building || !interactive()) return
  const moving = active.openings.moving
  const next = active.openings.toggle(id)
  if (next === undefined) return
  rememberOpenings(active)
  if (!moving) lastMotionTime = performance.now()
  publishOpenings(true)
  ctx.renderer.invalidate()
  return next
}
function advanceOpenings() {
  if (!active?.openings.moving) return
  const { openings, space } = active
  const eye = currentCamera && [currentCamera.position.x, currentCamera.position.z]
  const protectEye = space && eye && space.free(eye)
  const now = performance.now()
  let blockedId: string | undefined
  openings.advance(Math.min(.1, (now - lastMotionTime) / 1000), space ? id => {
    space.refreshMovables([id])
    if (protectEye && !space.free(eye!)) { blockedId = id; return false }
    return true
  } : undefined)
  lastMotionTime = now
  // Refresh once at the settled pose, including when a blocked opening reverses course.
  if (!openings.moving && lights) invalidateCachedShadows(lights)
  if (blockedId) rememberOpenings(active)
  publishOpenings(!!blockedId, blockedId)
}
const { render } = useLoop()
const exteriorBackdrop = new T.Color('#111722')
function renderFrame() {
  if (!currentCamera) return
  const renderer = ctx.renderer.instance as T.WebGLRenderer
  currentCamera.updateMatrixWorld()
  post ??= createPresentation(renderer, ctx.scene.value, currentCamera)
  post.render(currentCamera, !['interior', 'plan', 'ceiling'].includes(props.mode))
}
render((done) => {
  try {
    advanceOpenings()
    renderFrame()
  } catch (e) {
    emit('error', String(e))
  }
  done()
  if (active?.openings.moving) ctx.renderer.invalidate()
})
let generation = 0,
  building = false,
  alive = true,
  env: T.WebGLRenderTarget | undefined
function remove(o: Object3D | null) {
  if (o) {
    ctx.scene.value.remove(o)
    o.traverse((child) => {
      if (child instanceof T.SpotLight || child instanceof T.DirectionalLight || child instanceof T.PointLight)
        child.shadow.dispose()
    })
    disposeTree(o)
  }
}
function visibility({ root, model, surfaces }: SceneSnapshot) {
  applyVisibility(root, model, props.room, props.mode, props.cutaway, props.showCeilings)
  surfaces.length = 0
  root.traverseVisible(o => { if (o instanceof T.Mesh) surfaces.push(o) })
}
function refreshLighting() {
  if (!active) return
  const { root, model } = active
  const room = props.mode === 'interior' ? 'all' : props.room
  const schedule = props.lightingControls && resolveLighting(model, room, props.lighting, props.lightingControls)
  const fixtures = schedule?.fixtures ?? presentationLightSpecs(model, room, props.lighting)
  updateEmitters(root, model, fixtures)
  updateWindowAppearance(root, schedule ? exteriorWindowIds(model) : [], schedule?.windows.map(window => window.id) ?? [])
  ctx.scene.value.background = schedule ? exteriorBackdrop : null
  remove(lights)
  lights = schedule ? makeInteriorLighting(schedule, model, props.room) : makeLighting(fixtures, props.lighting, props.mode === 'ceiling')
  ctx.scene.value.add(lights)
  ctx.scene.value.environmentIntensity = schedule ? 0 : props.lighting === 'evening' ? 0.12 : 0.5
  ctx.renderer.invalidate()
}
function refreshAnnotations() {
  remove(annotations)
  annotations = null
  if (!active) return
  const electrical = props.mode === 'electrical' || props.mode === 'plan'
  if (!electrical && !props.dimensions) return
  const { root, model } = active
  annotations = new T.Group()
  if (electrical) annotations.add(makeElectricalAnnotations(model, props.room, root))
  if (props.dimensions) annotations.add(makeAnnotations(model, props.room, root, null, props.mode === 'ceiling'))
  ctx.scene.value.add(annotations)
}
function presentation() {
  if (!active) return
  const { model } = active
  refreshLighting()
  refreshAnnotations()
  disposeMirrors(mirrors)
  mirrors = ['plan', 'ceiling', 'electrical'].includes(props.mode)
    ? null
    : makeMirrors(model, props.mode === 'interior' ? 'all' : props.room)
  if (mirrors) ctx.scene.value.add(mirrors)
  ctx.renderer.invalidate()
}
function cameraSpec(scene: SceneSnapshot, aspect: number) {
  const posed = Object.keys(scene.openings.snapshot()).length > 0
  const bounds = visibleBounds(scene.root, posed ? undefined : scene.bounds)
  const spec = fitOrthographic(presets(scene.root, undefined, bounds)[props.mode], scene.root, aspect, bounds)
  // Reserve space for outer dimension labels and plan controls.
  if (props.mode === 'plan') spec.verticalSpan *= 1.25
  return spec
}
function roomCamera(scene: SceneSnapshot) {
  const { model, space } = scene
  const aspect = ctx.sizes.aspectRatio.value || 1.6
  const spec = cameraSpec(scene, aspect)
  const camera = makeCamera(spec, aspect)
  if (space) {
    const polygon = model.rooms.find(r => r.id === props.room)?.polygon
    const point = safeWalkingStart(
      [camera.position.x, camera.position.z],
      space,
      polygon?.map(p => p.map(n => n / 1000)),
    )
    camera.position.x = point[0]
    camera.position.z = point[1]
    camera.updateMatrixWorld()
  }
  return { camera, target: spec.target as [number, number, number] }
}
function setRoomCamera(pose: ReturnType<typeof roomCamera>) {
  releaseIndoorControls?.()
  releaseIndoorControls = undefined
  if (currentCamera) ctx.camera.deregisterCamera(currentCamera)
  const camera = pose.camera
  currentCamera = camera
  ctx.camera.registerCamera(camera, true)
  target.value = pose.target
  cameraKey.value++
  // Wait for the old orbit controller to unmount before attaching indoor input.
  nextTick(() => {
    if (!alive || camera !== currentCamera || props.mode !== 'interior' || !(camera instanceof T.PerspectiveCamera)) return
    releaseIndoorControls = bindIndoorControls(camera,
      (ctx.renderer.instance as T.WebGLRenderer).domElement,
      () => { ctx.renderer.invalidate(); queuePick() },
      point => active?.space?.free(point) ?? false)
  })
  ctx.renderer.invalidate()
}
function resetCamera() {
  if (active && Boolean(active.space) === (props.mode === 'interior'))
    setRoomCamera(roomCamera(active))
}
watch(
  [() => props.model, () => props.studyId, () => props.colorId, () => props.mode === 'interior', () => props.customModel],
  async ([base, studyId, colorId, inside, custom], _, onCleanup) => {
    const token = ++generation
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const samePose = (scene: SceneSnapshot) => scene.base === base && scene.studyId === studyId &&
      scene.custom === custom && Boolean(scene.space) === inside
    if (active && samePose(active) && active.colorId === colorId) {
      building = false
      emit('ready', active.model, active.studyId, active.colorId)
      return
    }
    building = true
    emit('busy')
    let built: T.Group | undefined
    try {
      // Each color has compiled bindings on the same meshes; keep the camera, lights and collisions.
      if (!custom && active && samePose(active)) {
        active.model = repaintViewerPreset(active.root, colorId)
        active.colorId = colorId
        ctx.renderer.invalidate()
        building = false
        publishOpenings(true)
        emit('ready', active.model, studyId, colorId)
        return
      }
      let next = previous
      if (!next || !samePose(next) || (custom && next.colorId !== colorId)) {
        const loaded = custom
          ? await (await import('../scene/custom-viewer-scene.ts')).buildCustomViewerScene(base, studyId, colorId, inside)
          : await loadViewerPreset(studyId, colorId, inside, controller.signal)
        built = loaded.root
        if (token !== generation || !alive) return
        next = {
          base, studyId, colorId, custom, recipeId: loaded.recipeId, bounds: loaded.bounds,
          model: loaded.model, root: loaded.root, openings: createOpeningController(loaded.root),
          surfaces: [], openingRooms: openingRooms(loaded.model),
          space: inside ? walkingSpace(loaded.model, loaded.root, loaded.bounds) : null,
        }
      } else if (next.colorId !== colorId) {
        next.model = repaintViewerPreset(next.root, colorId)
        next.colorId = colorId
      }
      for (const [id, open] of Object.entries(choices.get(base)?.get(studyId) ?? {}))
        next.openings.set(id, open, true)
      next.space?.refreshMovables()
      visibility(next)
      const walkingCamera = active?.base === next.base && active.space && next.space && currentCamera instanceof T.PerspectiveCamera
        ? currentCamera : null
      let eye: number[] | undefined
      const sameLayout = currentCamera && active?.base === next.base && Boolean(active.space) === inside
      const pose = walkingCamera || sameLayout ? null : roomCamera(next)
      if (walkingCamera && next.space) {
        const { x, z } = walkingCamera.position
        // Keep a person in their actual room, which may differ from their chosen starting room.
        const polygon = next.model.rooms.find(room =>
          room.polygon && pointInPolygon([x * 1000, z * 1000], room.polygon),
        )?.polygon
        eye = safeWalkingStart([x, z], next.space, polygon?.map(p => p.map(n => n / 1000)))
      }
      // Commit only after the replacement is built and the current eye point is validated.
      if (previous && previous !== next) disposeTree(previous.root)
      active?.root.removeFromParent()
      previous = active
      active = next
      built = undefined
      ctx.scene.value.add(next.root)
      if (walkingCamera && eye) {
        walkingCamera.position.x = eye[0]
        walkingCamera.position.z = eye[1]
        walkingCamera.updateMatrixWorld()
      }
      presentation()
      if (pose) setRoomCamera(pose)
      building = false
      publishOpenings(true)
      emit('ready', next.model, next.studyId, next.colorId)
    } catch (e) {
      if (token !== generation || !alive) return
      building = false
      if (active && Boolean(active.space) === inside) emit('ready', active.model, active.studyId, active.colorId)
      emit('error', String(e))
    } finally {
      if (built) disposeTree(built)
    }
  },
  { immediate: true },
)
watch(
  [() => props.room, () => props.mode],
  () => {
    if (!active || Boolean(active.space) !== (props.mode === 'interior')) return
    visibility(active)
    presentation()
    resetCamera()
    publishOpenings(true)
  },
)
watch(() => [props.cutaway, props.showCeilings], () => {
  if (active) visibility(active)
  publishOpenings(true)
  refreshAnnotations()
  ctx.renderer.invalidate()
})
watch(() => props.dimensions, () => {
  refreshAnnotations()
  ctx.renderer.invalidate()
})
watch(() => [props.lighting, props.lightingControls], refreshLighting)
watch(
  () => ctx.sizes.aspectRatio.value,
  (aspect) => {
    if (!currentCamera) return
    if (currentCamera instanceof T.PerspectiveCamera) currentCamera.aspect = aspect
    else {
      const half = active
        ? cameraSpec(active, aspect).verticalSpan / 2
        : (currentCamera.top - currentCamera.bottom) / 2
      currentCamera.top = half
      currentCamera.bottom = -half
      currentCamera.left = -half * aspect
      currentCamera.right = half * aspect
    }
    currentCamera.updateProjectionMatrix()
    ctx.renderer.invalidate()
  },
)
onMounted(() => {
  RectAreaLightUniformsLib.init()
  const r = ctx.renderer.instance as T.WebGLRenderer
  releaseOpeningInput = bindOpeningInput(r.domElement, point => { aim = point; queuePick() }, point => {
    const hit = pick(point)
    if (hit) toggleOpening(hit.id)
  })
  const pmrem = new T.PMREMGenerator(r),
    studio = new RoomEnvironment()
  env = pmrem.fromScene(studio, 0.04)
  ctx.scene.value.environment = env.texture
  ctx.renderer.invalidate()
  studio.dispose()
  pmrem.dispose()
})
onBeforeUnmount(() => {
  alive = false
  releaseIndoorControls?.()
  releaseOpeningInput?.()
  cancelAnimationFrame(queuedPick)
  generation++
  for (const o of [active?.root ?? null, previous?.root ?? null, lights, annotations]) remove(o)
  if (currentCamera) ctx.camera.deregisterCamera(currentCamera)
  disposeMirrors(mirrors)
  post?.dispose()
  ctx.scene.value.background = null
  ctx.scene.value.environment = null
  env?.dispose()
})
async function exportCurrent() {
  if (!active || !currentCamera || building || Boolean(active.space) !== (props.mode === 'interior'))
    throw new Error('Scene is not ready')
  const { root, model } = active
  const { room, lighting, mode, lightingControls } = props
  const camera = snapshotCamera(currentCamera)
  const snapshot = root.clone(true)
  const materials = new Map<T.Material, T.Material>()
  const copyMaterial = (material: T.Material) => {
    let copy = materials.get(material)
    if (!copy) {
      copy = material.clone()
      materials.set(material, copy)
    }
    return copy
  }
  // Capture visibility and emitter intensity before the async exporter yields.
  // Geometry and image sources are immutable and can be shared with the live view.
  snapshot.traverse(object => {
    if (!(object instanceof T.Mesh)) return
    object.material = Array.isArray(object.material)
      ? object.material.map(copyMaterial)
      : copyMaterial(object.material)
  })
  try {
    const schedule = lightingControls && resolveLighting(model, mode === 'interior' ? 'all' : room, lighting, lightingControls)
    const { exportScene } = await import('../scene/export.ts')
    return await exportScene(snapshot, model, camera, room, lighting, mode, schedule)
  } finally {
    materials.forEach(material => material.dispose())
  }
}
function screenshot() {
  if (!currentCamera) throw new Error('Camera is not ready')
  const r = ctx.renderer.instance as T.WebGLRenderer
  renderFrame()
  return screenshotWithNotice(r.domElement, renderNotice(active?.model ?? props.model, props.room))
}
defineExpose({
  toggleOpening,
  openingPose: () => active?.openings.snapshot() ?? {},
  exportCurrent,
  screenshot,
  resetCamera,
  manifest: () => active ? (active.bounds && !Object.keys(active.openings.snapshot()).length ? structuredClone(active.bounds) : geometryManifest(active.root)) : [],
  recipeId: () => active?.recipeId,
  camera: () => (currentCamera ? snapshotCamera(currentCamera) : null),
  viewState: () => {
    const labels: string[] = []
    annotations?.traverse((o) => { if (o.userData.dimension) labels.push(o.userData.label) })
    return { visible: active?.root.children.filter((o) => o.visible).map((o) => o.userData.entityId) ?? [], dimensions: labels,
      camera:currentCamera?snapshotCamera(currentCamera):null,walking:!!releaseIndoorControls }
  },
})
</script>
<template>
  <OrbitControls
    v-if="mode !== 'interior'"
    :key="cameraKey"
    :target="target"
    make-default
    :enable-damping="true"
    :damping-factor="0.1"
    :min-distance="0.15"
    :max-distance="15"
    :min-zoom="0.5"
    :max-zoom="5"
    :max-polar-angle="['plan', 'ceiling'].includes(mode) ? Math.PI : Math.PI / 2 - 0.02"
    :enable-rotate="!['plan', 'ceiling'].includes(mode)"
    @change="ctx.renderer.invalidate(); queuePick()"
  />
</template>
