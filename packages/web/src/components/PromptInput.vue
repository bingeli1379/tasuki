<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue'
import { completionAt, piecesOf, type Piece } from '../skill-completion'

// A rule's prompt, typed as plain text and saved as typed. A layer behind the transparent text
// colours the agent's skills and shows the rest of a skill being typed in grey, the way the
// claude terminal does; Tab takes it (D126). Both layers are monospace with the same box, so
// the caret lines up with what shows.
const props = defineProps<{
  skills: readonly { name: string; description: string }[]
  placeholder?: string
}>()
const text = defineModel<string>({ required: true })

const area = useTemplateRef('area')
// -1 while a range is selected: nothing is offered then.
const caret = ref(-1)
// Escape hides the offer until something else is typed.
const dismissed = ref(false)

const names = computed(() => props.skills.map((s) => s.name))
const completion = computed(() =>
  dismissed.value || caret.value < 0
    ? undefined
    : completionAt(text.value, caret.value, names.value),
)
const pieces = computed((): Piece[] => {
  const c = completion.value
  if (c === undefined) return piecesOf(text.value, names.value)
  return [
    ...piecesOf(text.value.slice(0, caret.value), names.value),
    { text: c.ghost, ghost: true },
    ...(c.others > 0 ? [{ text: ` +${c.others}`, ghost: true }] : []),
    ...piecesOf(text.value.slice(caret.value), names.value),
  ]
})
const offered = computed(() => {
  const name = completion.value?.name
  return name === undefined ? undefined : props.skills.find((s) => s.name === name)
})

function sync(): void {
  const el = area.value
  if (!el) return
  caret.value = el.selectionStart === el.selectionEnd ? el.selectionEnd : -1
  // Grows with the text instead of scrolling: a scrollbar would narrow it and not the layer.
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}

function typed(): void {
  dismissed.value = false
  void nextTick(sync)
}

function keydown(e: KeyboardEvent): void {
  const c = completion.value
  if (c === undefined) return
  if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault()
    const at = caret.value
    text.value = `${text.value.slice(0, at)}${c.ghost} ${text.value.slice(at)}`
    void nextTick(() => {
      const end = at + c.ghost.length + 1
      area.value?.setSelectionRange(end, end)
      sync()
    })
  } else if (e.key === 'Escape') {
    e.stopPropagation()
    dismissed.value = true
  }
}

onMounted(sync)
watch(text, () => void nextTick(sync))
</script>

<template>
  <div class="flex flex-col gap-1">
    <div
      class="relative rounded-md bg-default ring ring-accented ring-inset focus-within:ring-2 focus-within:ring-primary"
    >
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 overflow-hidden px-2.5 py-1.5 font-mono text-sm/6 break-words whitespace-pre-wrap text-default"
      >
        <template v-for="(p, i) in pieces" :key="i"
          ><span v-if="p.skill" class="rounded-sm bg-primary/10 text-primary">{{ p.text }}</span
          ><span v-else-if="p.ghost" class="text-dimmed">{{ p.text }}</span
          ><template v-else>{{ p.text }}</template></template
        >{{ '​' }}
      </div>
      <textarea
        ref="area"
        v-model="text"
        aria-label="Prompt"
        :placeholder="placeholder"
        rows="4"
        spellcheck="false"
        class="relative block min-h-24 w-full resize-none overflow-hidden bg-transparent px-2.5 py-1.5 font-mono text-sm/6 break-words whitespace-pre-wrap text-transparent caret-(--ui-text-highlighted) outline-none placeholder:text-dimmed"
        @input="typed"
        @keydown="keydown"
        @keyup="sync"
        @click="sync"
        @select="sync"
        @blur="caret = -1"
      />
    </div>
    <p v-if="offered" class="text-xs text-muted">
      <span class="font-mono text-primary">/{{ offered.name }}</span>
      {{ offered.description }}
      <span class="text-dimmed">· Tab to take it</span>
    </p>
  </div>
</template>
