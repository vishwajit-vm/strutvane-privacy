/**
 * The README's copy-paste sources for other packages' tables (#30) must be valid definitions:
 * a typo there (an empty `columns`, a bad name) would only surface in a user's app at boot.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { tableSource } from '../src/table-source.ts'

/** Every `tableSource({ … })` call in the README's "Other Strutvane packages" section. */
function readmeSources(): string[] {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const start = readme.indexOf('### Other Strutvane packages')
  const section = readme.slice(start, readme.indexOf('\n## ', start))
  return [...section.matchAll(/tableSource\(\{[\s\S]*?\} \}\),/g)].map((match) => match[0])
}

describe('the README sources for other packages', () => {
  it('are all valid tableSource definitions, global for tables without a tenant column', () => {
    const calls = readmeSources()
    expect(calls.length).toBeGreaterThanOrEqual(6)
    for (const call of calls) {
      // The snippet is plain object literals with arrow functions: evaluate it against the real
      // tableSource, which throws on any invalid option.
      const build = new Function('tableSource', `return ${call.slice(0, -1)}`) as (
        make: typeof tableSource,
      ) => { name: string; scope: string }
      const source = build(tableSource)
      if (source.name.startsWith('auth-')) expect(source.scope).toBe('global')
    }
  })
})
