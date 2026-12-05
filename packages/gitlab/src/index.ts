import { API_VERSION, definePlugin, type Plugin } from '@tasuki/core'
import { createHttp } from './client'
import { createGitLabSource, people, type GitLabOptions } from './source'

export * from './client'
export * from './source'

const given = (options: unknown, key: string): string | undefined => {
  const v = (options as Record<string, unknown> | undefined)?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

export function parseOptions(options: unknown): GitLabOptions {
  const baseUrl = (given(options, 'baseUrl') ?? 'https://gitlab.com').replace(/\/+$/, '')
  if (!/^https?:\/\/[^/]+$/.test(baseUrl))
    throw new Error('options.baseUrl must be the address of a GitLab, e.g. https://gitlab.com')
  const project = given(options, 'project')?.replace(/^\/+|\/+$/g, '')
  if (project === undefined || !project.includes('/'))
    throw new Error("options.project must be the project's path, group/name")
  const token = given(options, 'token')
  if (token === undefined) throw new Error('options.token is needed')
  const assignee = given(options, 'assignee')
  return { baseUrl, project, token, ...(assignee === undefined ? {} : { assignee }) }
}

const plugin: Plugin = definePlugin({
  name: '@tasuki/gitlab',
  apiVersion: API_VERSION,
  source: (_, options) => {
    const parsed = parseOptions(options)
    return createGitLabSource(createHttp(parsed.baseUrl, parsed.token), parsed)
  },
  forms: {
    source: {
      fields: [
        {
          key: 'baseUrl',
          label: 'GitLab address',
          type: 'text',
          placeholder: 'https://gitlab.com',
          description: 'Optional: gitlab.com when left blank.',
        },
        {
          key: 'project',
          label: 'Project',
          type: 'text',
          required: true,
          placeholder: 'group/name',
        },
        {
          key: 'token',
          label: 'Token',
          type: 'secret',
          required: true,
          description: 'A personal or project access token with the api scope.',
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
        const { baseUrl, project, token } = parseOptions(options)
        const found = await people(createHttp(baseUrl, token), project)
        return { assignee: found.map((p) => ({ value: p.id, label: p.name })) }
      },
    },
  },
})

export default plugin
