import { describe, expect, it } from 'vitest'
import { slashed, within } from '../src/paths.ts'

describe('within', () => {
  it('matches the directory and what is under it, and nothing beside it', () => {
    const inside = within('/site/.contentmap', 'darwin')
    expect(inside('/site/.contentmap')).toBe(true)
    expect(inside('/site/.contentmap/index.js')).toBe(true)
    expect(inside('/site/.contentmap/posts/hello.js')).toBe(true)
    // A shared prefix is not containment.
    expect(inside('/site/.contentmap-old/index.js')).toBe(false)
    expect(inside('/site/src/app.ts')).toBe(false)
  })

  it('ignores a trailing slash on the directory', () => {
    expect(within('/site/.contentmap/', 'linux')('/site/.contentmap/index.js')).toBe(true)
  })

  it('matches Vite’s forward-slash ids against a Windows output directory', () => {
    // The bug: `${generatedDir}/index.js` on Windows is `C:\\...\\.contentmap/index.js`,
    // which no Vite id ever equals, so not even the barrel was invalidated.
    const inside = within('C:\\Users\\me\\site\\.contentmap', 'win32')
    expect(inside('C:/Users/me/site/.contentmap/index.js')).toBe(true)
    expect(inside('C:/Users/me/site/.contentmap/posts/hello.js')).toBe(true)
    expect(inside('C:/Users/me/site/.contentmap-old/index.js')).toBe(false)
  })

  it('folds case on Windows, where the filesystem does', () => {
    const inside = within('C:\\Users\\Me\\Site\\.contentmap', 'win32')
    expect(inside('c:/users/me/site/.contentmap/index.js')).toBe(true)
  })

  it('does not fold case elsewhere, where the filesystem may not', () => {
    expect(within('/site/Generated', 'linux')('/site/generated/index.js')).toBe(false)
  })
})

describe('slashed', () => {
  it('spells a Windows path the way Vite spells an id', () => {
    expect(slashed('C:\\Users\\me\\site\\.contentmap')).toBe('C:/Users/me/site/.contentmap')
    expect(slashed('/site/.contentmap')).toBe('/site/.contentmap')
  })
})
