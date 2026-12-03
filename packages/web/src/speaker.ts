import type { Comment } from './api'

// How a comment shows who wrote it, so an agent's reads apart from a person's at a glance.
export const SPEAKER: Record<Comment['author'], { icon: string; card: string }> = {
  human: { icon: 'i-lucide-circle-user', card: 'border-default' },
  agent: { icon: 'i-lucide-bot', card: 'border-primary/30 bg-primary/5' },
  engine: { icon: 'i-lucide-settings', card: 'border-default bg-elevated/50' },
}
