export interface JiraOptions {
  baseUrl: string
  email: string
  apiToken: string
  project: string
  // Issue type ids, not names: names are translated per user locale (D50). An issue of any of
  // items is an item, new ones are made as the first; task is the sub-task type new tasks are
  // made as, while a sub-task of any type under an item is a task (D152).
  issueTypes: { items: string[]; task: string }
  // The issue link type id for "blocks" between tasks.
  dependencyLinkType: string
  // The account id whose items the engine takes; unset: everyone's (D133).
  assignee?: string
  // Field ids of paragraph (rich text) fields read beside the description, read-only (D153).
  paragraphFields?: string[]
}

function requireStrings(value: unknown, path: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((v) => typeof v !== 'string' || v === '')
  )
    throw new Error(`options.${path} must be a non-empty array of strings`)
  return value as string[]
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value === '')
    throw new Error(`options.${path} must be a non-empty string`)
  return value
}

export function parseOptions(raw: unknown): JiraOptions {
  const o = (raw ?? {}) as Record<string, unknown>
  const types = (o['issueTypes'] ?? {}) as Record<string, unknown>
  return {
    baseUrl: requireString(o['baseUrl'], 'baseUrl').replace(/\/+$/, ''),
    email: requireString(o['email'], 'email'),
    apiToken: requireString(o['apiToken'], 'apiToken'),
    project: requireString(o['project'], 'project'),
    issueTypes: {
      items: requireStrings(types['items'], 'issueTypes.items'),
      task: requireString(types['task'], 'issueTypes.task'),
    },
    dependencyLinkType: requireString(o['dependencyLinkType'], 'dependencyLinkType'),
    ...(typeof o['assignee'] === 'string' && o['assignee'] !== ''
      ? { assignee: o['assignee'] }
      : {}),
    ...(o['paragraphFields'] === undefined ||
    (Array.isArray(o['paragraphFields']) && o['paragraphFields'].length === 0)
      ? {}
      : { paragraphFields: requireStrings(o['paragraphFields'], 'paragraphFields') }),
  }
}
