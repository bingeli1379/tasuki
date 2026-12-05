import { API_VERSION, definePlugin, type Plugin } from '@tasuki/core'
import { createHttp } from './client'
import { createGitHubSource, people, type GitHubOptions } from './source'

export * from './client'
export * from './source'

const given = (options: unknown, key: string): string | undefined => {
  const v = (options as Record<string, unknown> | undefined)?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

export function parseOptions(options: unknown): GitHubOptions {
  const repo = given(options, 'repo')
  if (repo === undefined || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error('options.repo must be owner/name')
  const token = given(options, 'token')
  if (token === undefined) throw new Error('options.token is needed')
  const assignee = given(options, 'assignee')
  return { repo, token, ...(assignee === undefined ? {} : { assignee }) }
}

const plugin: Plugin = definePlugin({
  name: '@tasuki/github',
  apiVersion: API_VERSION,
  source: (_, options) => {
    const parsed = parseOptions(options)
    return createGitHubSource(createHttp(parsed.token), parsed)
  },
  forms: {
    source: {
      fields: [
        { key: 'repo', label: 'Repo', type: 'text', required: true, placeholder: 'owner/name' },
        {
          key: 'token',
          label: 'Token',
          type: 'secret',
          required: true,
          description:
            'A fine-grained token with read and write access to issues on the repo, or a classic one with repo.',
        },
        {
          key: 'assignee',
          label: 'Assignee',
          type: 'select',
          narrows: true,
          placeholder: 'Everyone',
          description:
            'Every open issue comes onto the board; the agents work only on the ones assigned to them.',
        },
      ],
      async choices(options) {
        const { repo, token } = parseOptions(options)
        const found = await people(createHttp(token), repo)
        return { assignee: found.map((p) => ({ value: p.id, label: p.name })) }
      },
    },
  },
})

export default plugin
