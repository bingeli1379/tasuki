import { describe, expect, it } from 'vite-plus/test'
import { checkRequired } from './options-form'

describe('checkRequired', () => {
  const form = {
    fields: [
      { key: 'auth', label: 'Sign-in', type: 'select' as const },
      {
        key: 'env.KEY',
        label: 'API key',
        type: 'secret' as const,
        required: true,
        showWhen: { key: 'auth', value: 'api-key' },
      },
    ],
  }

  it('asks for a field only while the field it hangs on holds its value', () => {
    expect(checkRequired({ auth: 'api-key' }, form)).toBe('API key is required')
    expect(checkRequired({ auth: 'api-key', env: { KEY: 'k' } }, form)).toBeUndefined()
    expect(checkRequired({ auth: 'inherit-login' }, form)).toBeUndefined()
    expect(checkRequired({}, form)).toBeUndefined()
  })

  it('counts a field that takes several as empty with none picked (D152)', () => {
    const several = {
      fields: [
        { key: 'types', label: 'Types', type: 'select' as const, multiple: true, required: true },
      ],
    }
    expect(checkRequired({ types: [] }, several)).toBe('Types is required')
    expect(checkRequired({ types: ['10'] }, several)).toBeUndefined()
  })
})
