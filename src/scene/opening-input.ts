import { Raycaster, Vector2, type Camera, type Mesh } from 'three'
import type { Object3D } from 'three/src/core/Object3D.js'
import type { OpeningInfo } from './openings.ts'

type Aim = { x: number; y: number }
const ray = new Raycaster()
const pointer = new Vector2()

/** Only the nearest visible surface can receive the click, including fixed walls and frames. */
export function openingAt(
  camera: Camera, surfaces: Mesh[], aim: Aim,
  fromObject: (object: Object3D) => OpeningInfo | undefined,
) {
  camera.updateWorldMatrix(true, false)
  ray.setFromCamera(pointer.set(aim.x, aim.y), camera)
  const first = ray.intersectObjects(surfaces, false)[0]
  return first && fromObject(first.object)
}

/** Share pointer input with orbit/pan and indoor looking. Only a stationary primary tap activates. */
export function bindOpeningInput(
  canvas: HTMLCanvasElement,
  aimChanged: (aim: Aim | null) => void,
  activate: (aim: Aim | null) => void,
) {
  let press: { id: number; x: number; y: number } | undefined
  let aim: Aim | null = null
  let dragged = false
  function point(e: PointerEvent) {
    const bounds = canvas.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return null
    return {
      x: (e.clientX - bounds.left) / bounds.width * 2 - 1,
      y: 1 - (e.clientY - bounds.top) / bounds.height * 2,
    }
  }
  function down(e: PointerEvent) {
    if (press || !e.isPrimary) { dragged = true; return }
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
    press = { id: e.pointerId, x: e.clientX, y: e.clientY }
    dragged = false
    canvas.focus({ preventScroll: true })
  }
  const moved = (e: PointerEvent) => press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5
  function move(e: PointerEvent) {
    if (!e.isPrimary) return
    if (moved(e)) dragged = true
    if (e.pointerType === 'touch' || (press && dragged)) return
    aim = point(e)
    aimChanged(aim)
  }
  function up(e: PointerEvent) {
    if (press?.id !== e.pointerId) return
    const hit = point(e)
    const tap = !dragged && !moved(e) && hit && Math.abs(hit.x) <= 1 && Math.abs(hit.y) <= 1
    press = undefined
    aim = e.pointerType === 'touch' ? null : hit
    aimChanged(aim)
    if (tap) activate(hit)
  }
  function cancel(e: PointerEvent) {
    if (press?.id === e.pointerId) press = undefined
  }
  function leave() {
    aim = null
    aimChanged(null)
  }
  function key(e: KeyboardEvent) {
    if (e.code !== 'KeyE' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
    e.preventDefault()
    activate(aim)
  }
  const originalTab = canvas.getAttribute('tabindex')
  if (canvas.tabIndex < 0) canvas.tabIndex = 0
  canvas.addEventListener('pointerdown', down, true)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('pointerup', up, true)
  canvas.addEventListener('pointercancel', cancel)
  canvas.addEventListener('lostpointercapture', cancel)
  canvas.addEventListener('pointerleave', leave)
  canvas.addEventListener('keydown', key)
  return () => {
    canvas.removeEventListener('pointerdown', down, true)
    canvas.removeEventListener('pointermove', move)
    canvas.removeEventListener('pointerup', up, true)
    canvas.removeEventListener('pointercancel', cancel)
    canvas.removeEventListener('lostpointercapture', cancel)
    canvas.removeEventListener('pointerleave', leave)
    canvas.removeEventListener('keydown', key)
    if (originalTab === null) canvas.removeAttribute('tabindex')
    else canvas.setAttribute('tabindex', originalTab)
  }
}
