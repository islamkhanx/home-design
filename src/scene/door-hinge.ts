import type { Apartment, Entity } from '../domain/schema.ts'

/** Signed travel in the host wall's local coordinates, matching the walkthrough pose. */
export function openDoorAngle(door: Entity) {
  const authored = door.params?.doorAngle ?? 0
  if (authored) return Math.sign(authored) * Math.max(90, Math.abs(authored))
  return door.id === 'door' ? -90 : 90
}

export function doorLabel(door: Entity, apartment: Apartment) {
  if (door.name !== 'Дверной проём') return door.name
  const room = apartment.rooms.find(room => room.id === door.roomId)
  return room ? `${door.name} · ${room.name}` : door.name
}
