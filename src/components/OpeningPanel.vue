<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { OpeningInfo } from '../scene/openings.ts'

const props = defineProps<{
  items: readonly OpeningInfo[]
  focusedId: string | null
  blockedId?: string
  rooms: readonly {id: string; name: string}[]
  walking: boolean
}>()
const emit = defineEmits<{ toggle: [id: string] }>()
const expanded = ref(false)
const control = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const chooser = ref<HTMLSelectElement | null>(null)
const chosenId = ref('')
const focused = computed(() => props.items.find(item => item.id === props.focusedId))
const blocked = computed(() => props.items.find(item => item.id === props.blockedId))
const chosen = computed(() => props.items.find(item => item.id === chosenId.value) ?? props.items[0])
const groups = computed(() => props.rooms.map(room => ({
  id: room.id,
  name: room.name,
  items: props.items.filter(item => item.roomId === room.id),
})).filter(group => group.items.length))

async function showPanel() {
  if (expanded.value) {
    expanded.value = false
    return
  }
  chosenId.value = focused.value?.id ?? chosen.value?.id ?? ''
  expanded.value = true
  await nextTick()
  chooser.value?.focus({ preventScroll: true })
}
function escape(event: KeyboardEvent) {
  if (!expanded.value) return
  event.stopPropagation()
  expanded.value = false
  trigger.value?.focus({ preventScroll: true })
}
function dismissOutside(event: Event) {
  if (expanded.value && event.target instanceof Node && !control.value?.contains(event.target))
    expanded.value = false
}
onMounted(() => {
  document.addEventListener('pointerdown', dismissOutside)
  document.addEventListener('focusin', dismissOutside)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', dismissOutside)
  document.removeEventListener('focusin', dismissOutside)
})
</script>

<template>
  <div ref="control" class="opening-control" @keydown.esc="escape">
    <button ref="trigger" type="button" class="opening-trigger" :aria-expanded="expanded"
      aria-controls="viewer-opening-panel" @click="showPanel">Двери и мебель</button>
    <span v-if="blocked && !expanded" class="opening-warning" role="status">Отойдите от створки, чтобы её открыть или закрыть.</span>
    <span v-else-if="focused && !expanded" class="opening-hint">
      <kbd v-if="walking">E</kbd> {{ focused.open ? 'Закрыть' : 'Открыть' }} · {{ focused.label }}
    </span>
    <span v-else-if="!expanded" class="opening-hint">
      {{ walking ? 'WASD — идти · потяните для обзора' : 'Нажмите на дверь или фасад в 3D' }}
    </span>
    <section v-if="expanded" id="viewer-opening-panel" class="opening-panel" aria-label="Управление дверями и мебелью">
      <label for="viewer-opening-select">Дверь или фасад</label>
      <select id="viewer-opening-select" ref="chooser" :value="chosen?.id ?? ''"
        @change="chosenId = ($event.target as HTMLSelectElement).value">
        <optgroup v-for="group in groups" :key="group.id" :label="group.name">
          <option v-for="item in group.items" :key="item.id" :value="item.id">{{ item.label }}</option>
        </optgroup>
      </select>
      <button v-if="chosen" class="opening-action" type="button"
        @click="emit('toggle', chosen.id)">{{ chosen.open ? 'Закрыть' : 'Открыть' }}</button>
      <p v-if="blocked" role="status">Отойдите от створки, чтобы её открыть или закрыть.</p>
      <p v-else>В 3D нажмите на створку или ящик.<template v-if="walking"> С клавиатуры наведитесь на предмет и нажмите E.</template></p>
    </section>
  </div>
</template>

<style scoped>
.opening-control { position: relative; display: flex; align-items: center; gap: 10px; min-width: 0; color: #354031; }
.opening-control:has(.opening-panel) { z-index: 8; }
.opening-trigger, .opening-panel { border: 1px solid #d5d7cb; border-radius: 9px; background: #fcfbf6f5; box-shadow: 0 2px 12px #22291819; }
.opening-trigger { flex: none; min-height: 38px; padding: 6px 12px; color: inherit; font-size: 12px; font-weight: 650; white-space: nowrap; }
.opening-trigger:hover, .opening-trigger[aria-expanded="true"] { background: #eff0e7; }
.opening-hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: #fcfbf6eb; border-radius: 5px; padding: 5px 7px; }
.opening-hint kbd { font: 650 11px monospace; }
.opening-warning { position: absolute; bottom: calc(100% + 6px); left: 0; width: max-content; max-width: min(280px, 65vw); padding: 7px 9px; border-radius: 6px; background: #fcfbf6; }
.opening-panel { position: absolute; bottom: calc(100% + 7px); left: 0; width: min(330px, calc(100vw - 44px)); padding: 12px; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.opening-panel label { grid-column: 1/-1; padding: 0; background: transparent; font-size: 12px; font-weight: 650; }
.opening-panel select { min-width: 0; width: 100%; padding: 6px; border: 1px solid #bcc5b3; border-radius: 5px; background: white; color: inherit; font: inherit; }
.opening-action { min-height: 38px; border: 0; border-radius: 5px; padding: 6px 11px; background: #4d6443; color: white; font-size: 12px; }
.opening-panel p { grid-column: 1/-1; margin: 2px 0 0; color: #565d50; line-height: 1.5; }
.opening-control :focus-visible { outline: 2px solid #4e713f; outline-offset: 2px; }
@media (max-width: 1050px) { .opening-hint { display: none; } }
@media (pointer: coarse) { .opening-trigger, .opening-panel select, .opening-action { min-height: 44px; } }
</style>
