import { describe, expect, it } from 'vite-plus/test'
import { renderMarkdown } from './markdown'

describe('renderMarkdown', () => {
  it('gives a fenced or indented code block a Copy button, inline code none', () => {
    const fenced = renderMarkdown('```ts\nconst x = 1\n```', 'T-1')
    expect(fenced).toContain(
      '<div class="code-block"><button type="button" class="copy-code">Copy</button><pre>',
    )
    expect(renderMarkdown('    indented', 'T-1')).toContain('class="copy-code"')
    expect(renderMarkdown('some `code` inline', 'T-1')).not.toContain('copy-code')
  })
})
