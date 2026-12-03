<script setup lang="ts">
import { computed } from 'vue'
import type { Comment } from '../api'
import { renderMarkdown } from '../markdown'

// One line a button, the engine or an agent's move left on an item or a task, drawn on the
// Activity timeline: what happened, from where to where, why, then who and when.
const props = defineProps<{ comment: Comment; unitRef: string }>()

const who = computed(() =>
  props.comment.author === 'human'
    ? (props.comment.authorName ?? 'You')
    : props.comment.author === 'agent'
      ? 'Agent'
      : 'Engine',
)
// Every move is written with its two stations in bold (D82): what comes before them says what
// happened, what comes after is the reason, if any.
const MOVE = /^([\s\S]*?)\*\*([^*]+)\*\* → \*\*([^*]+)\*\*([\s\S]*)$/
const move = computed(() => {
  const [, lead = '', from, to, after = ''] = MOVE.exec(props.comment.body) ?? []
  if (from === undefined || to === undefined) return undefined
  const rest = after.replace(/^[.:]\s*/, '').trim()
  return {
    lead: renderMarkdown(lead.trim().replace(/:$/, ''), props.unitRef),
    from,
    to,
    rest: rest === '' ? '' : renderMarkdown(rest, props.unitRef),
  }
})
const html = computed(() => renderMarkdown(props.comment.body, props.unitRef))
</script>

<template>
  <li :aria-label="`Activity by ${who}`" class="relative flex flex-col gap-1 text-sm">
    <span
      aria-hidden="true"
      class="absolute -start-[21.5px] top-1.5 size-2.5 rounded-full bg-accented ring-4 ring-(--ui-bg)"
    />
    <template v-if="move">
      <!-- eslint-disable-next-line vue/no-v-html -- markdown-it with html disabled -->
      <div class="font-medium text-highlighted [&_p]:inline" v-html="move.lead" />
      <span class="flex flex-wrap items-center gap-1">
        <UBadge :label="move.from" color="neutral" variant="outline" size="sm" />
        <span aria-hidden="true" class="text-muted">→</span>
        <span class="sr-only">to</span>
        <UBadge :label="move.to" color="neutral" variant="outline" size="sm" />
      </span>
      <!-- eslint-disable-next-line vue/no-v-html -- markdown-it with html disabled -->
      <div v-if="move.rest" class="markdown text-xs text-toned" v-html="move.rest" />
    </template>
    <!-- eslint-disable-next-line vue/no-v-html -- markdown-it with html disabled -->
    <div v-else class="markdown font-medium text-highlighted" v-html="html" />
    <span class="text-xs text-muted">
      {{ who }},
      <time :datetime="comment.createdAt">{{ new Date(comment.createdAt).toLocaleString() }}</time>
    </span>
  </li>
</template>
