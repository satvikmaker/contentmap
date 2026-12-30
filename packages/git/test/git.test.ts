import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBuilder } from '../../contentmap/src/builder.ts'
import { CONFIG, fixtureTest, importGenerated } from '../../contentmap/test/helpers.ts'
import { gitHistory, gitInfo, type GitOptions } from '../src/index.ts'
import { parseLog } from '../src/log.ts'
import { commit, day, git, page, repository, write, type Step } from './repo.ts'

/** Ask about files of a repository, and collect what is warned about. */
function ask(dir: string, options: GitOptions = {}) {
  const warnings: string[] = []
  const logger = { warn: (message: string) => warnings.push(message) }
  const ctx = (path: string) => ({ sourcePath: join(dir, path), logger })
  return {
    warnings,
    info: async (path: string) => await gitInfo(ctx(path), options),
    subjects: async (path: string) =>
      (await gitHistory(ctx(path), options)).map(({ subject }) => subject),
    history: async (path: string) => await gitHistory(ctx(path), options)
  }
}
const nobody = { created: undefined, updated: undefined, authors: [] }

afterEach(() => void vi.unstubAllEnvs())

describe('dates and authors', () => {
  fixtureTest('come from the first and the last commit of a file', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'a.md': page('a'), 'b.md': page('b') } },
      { day: 2, by: 'Bob <bob@example.com>', write: { 'a.md': page('a', 'more') } },
      { day: 3, write: { 'b.md': page('b', 'more') } },
      { day: 4, message: 'nothing here', write: { 'other.txt': 'x' } }
    ])
    const { info, warnings, history } = ask(fixture.dir)
    expect(await info('a.md')).toEqual({
      created: day(1),
      updated: day(2),
      authors: [
        { name: 'Bob', commits: 1 },
        { name: 'Ada', commits: 1 }
      ]
    })
    expect(await info('b.md')).toEqual({
      created: day(1),
      updated: day(3),
      authors: [{ name: 'Ada', commits: 2 }]
    })
    expect(await history('a.md')).toEqual([
      {
        hash: git(fixture.dir, 'rev-parse', 'main~2'),
        date: day(2),
        authored: day(2),
        subject: 'day 2',
        authors: [{ name: 'Bob' }]
      },
      expect.objectContaining({ subject: 'day 1', authors: [{ name: 'Ada' }] })
    ])
    expect(warnings).toEqual([])
  })

  fixtureTest('are none for a file that is not committed', async ({ fixture }) => {
    repository(fixture.dir, [{ day: 1, write: { 'a.md': 'a' } }])
    write(fixture.dir, 'new.md', 'new')
    const { info, warnings } = ask(fixture.dir)
    expect(await info('new.md')).toEqual(nobody)

    // Nor in a repository without a commit.
    const empty = join(fixture.dir, 'empty')
    mkdirSync(empty)
    git(empty, 'init', '-q')
    write(empty, 'a.md', 'a')
    expect(await info('empty/a.md')).toEqual(nobody)
    // A document from a loader has no file at all.
    const logger = { warn: (m: string) => warnings.push(m) }
    expect(await gitInfo({ sourcePath: undefined, logger })).toEqual(nobody)
    expect(warnings).toEqual([])
  })

  fixtureTest('tell when it was committed from when it was written', async ({ fixture }) => {
    repository(fixture.dir, [{ day: 9, authored: 2, write: { 'a.md': 'a' } }])
    const { info, history } = ask(fixture.dir)
    expect((await info('a.md')).updated).toEqual(day(9))
    expect((await history('a.md'))[0]).toMatchObject({ date: day(9), authored: day(2) })
  })

  fixtureTest('name each person once, and co-authors too', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, by: 'Ada <ada@example.com>', write: { 'a.md': '1' } },
      {
        day: 2,
        by: 'Bob <bob@example.com>',
        message:
          'pair\n\nCo-authored-by: Cy Ng <cy@example.com>\nco-authored-by: Ada <ada@example.com>',
        write: { 'a.md': '2' }
      },
      // The same address in capitals, then the same name from another machine.
      { day: 3, by: 'Ada Lovelace <ADA@example.com>', write: { 'a.md': '3' } },
      { day: 4, by: 'Ada Lovelace <ada@laptop.local>', write: { 'a.md': '4' } },
      { day: 5, by: 'Old Name <old@example.com>', write: { 'a.md': '5' } }
    ])
    // Git maps the author of a commit by itself, and nobody it finds in a message.
    write(
      fixture.dir,
      '.mailmap',
      'Bob <bob@example.com> Old Name <old@example.com>\nCyra Ng <cyra@example.com> <cy@example.com>\n'
    )
    expect((await ask(fixture.dir).info('a.md')).authors).toEqual([
      { name: 'Ada Lovelace', commits: 4 },
      { name: 'Bob', commits: 2 },
      { name: 'Cyra Ng', commits: 1 }
    ])
    // An address is personal: only when it is asked for.
    expect(JSON.stringify(await ask(fixture.dir).history('a.md'))).not.toContain('@')
    expect((await ask(fixture.dir, { emails: true }).info('a.md')).authors[1]).toEqual({
      name: 'Bob',
      email: 'bob@example.com',
      commits: 2
    })
  })

  fixtureTest('can leave out commits that say nothing', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, message: 'style: import', write: { 'a.md': '1', 'b.md': '1' } },
      { day: 2, by: 'Bob <bob@example.com>', message: 'Write', write: { 'a.md': '2' } },
      {
        day: 3,
        by: 'bot <bot@example.com>',
        message: 'style: all',
        write: { 'a.md': '3', 'b.md': '3' }
      }
    ])
    const ignore: GitOptions['ignore'] = ({ subject, authors }) =>
      subject.startsWith('style:') && authors[0]!.email!.endsWith('example.com')
    const { info, subjects } = ask(fixture.dir, { ignore })
    expect(await info('a.md')).toEqual({
      created: day(1),
      updated: day(2),
      authors: [{ name: 'Bob', commits: 1 }]
    })
    expect(await subjects('a.md')).toEqual(['Write'])
    // Nothing else is left: it changed when it was made.
    expect(await info('b.md')).toEqual({
      created: day(1),
      updated: day(1),
      authors: [{ name: 'Ada', commits: 1 }]
    })
  })
})

describe('renames', () => {
  fixtureTest('are followed, with and without an edit', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'posts/a.md': page('a') } },
      { day: 2, move: [['posts/a.md', 'content/blog/a.md']] },
      {
        day: 3,
        move: [['content/blog/a.md', 'content/blog/b.mdx']],
        write: { 'content/blog/b.mdx': page('a', 'edit') }
      },
      { day: 4, write: { 'content/blog/b.mdx': page('a', 'edit again') } }
    ])
    const { info, subjects } = ask(fixture.dir)
    expect((await info('content/blog/b.mdx')).created).toEqual(day(1))
    expect(await subjects('content/blog/b.mdx')).toEqual(['day 4', 'day 3', 'day 2', 'day 1'])
  })

  fixtureTest('keep two files apart that traded names', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'a.md': page('one') } },
      { day: 2, write: { 'b.md': page('two') } },
      // git calls it two edits unless both also moved.
      {
        day: 3,
        move: [
          ['a.md', 'x/b.md'],
          ['b.md', 'x/a.md']
        ]
      },
      { day: 4, write: { 'a.md': page('three') } },
      { day: 5, write: { 'a.md': page('three', 'edit') } }
    ])
    const { subjects } = ask(fixture.dir)
    expect(await subjects('x/b.md')).toEqual(['day 3', 'day 1'])
    expect(await subjects('x/a.md')).toEqual(['day 3', 'day 2'])
    // A new file under an old name is a new file. It had the first date and
    // the authors of the one that moved away.
    expect(await subjects('a.md')).toEqual(['day 5', 'day 4'])
  })

  fixtureTest(
    'are no reason to forget a file that was deleted and put back',
    async ({ fixture }) => {
      repository(fixture.dir, [
        { day: 1, write: { 'a.md': page('a') } },
        { day: 2, write: { 'a.md': page('a', 'edit') } },
        { day: 3, remove: ['a.md'] },
        { day: 4, write: { 'a.md': page('a', 'edit') } }
      ])
      expect(await ask(fixture.dir).subjects('a.md')).toEqual(['day 4', 'day 2', 'day 1'])
    }
  )

  fixtureTest('are followed when one commit moves a whole site', async ({ fixture }) => {
    // Git gives up at 1,000 moved and edited files, and then calls each new.
    // Names that differ would help it, and `index.md` is what many sites use.
    const paths = Array.from({ length: 1100 }, (_, i) => i)
    repository(fixture.dir, [
      { day: 1, write: Object.fromEntries(paths.map(i => [`old/${i}/index.md`, page(`p${i}`)])) },
      {
        day: 2,
        move: [['old', 'new']],
        write: Object.fromEntries(paths.map(i => [`new/${i}/index.md`, page(`p${i}`, 'edit')]))
      }
    ])
    expect(await ask(fixture.dir).subjects('new/7/index.md')).toEqual(['day 2', 'day 1'])
  })

  it('are in doubt when one commit moves more files than git compares', () => {
    const zero = '0'.repeat(40)
    const blob = '1'.repeat(40)
    const log = (files: number): Set<number> => {
      const change = (i: number): string =>
        `:100644 000000 ${blob} ${zero} D\0old/${i}.md\0:000000 100644 ${zero} ${blob} A\0new/${i}.md\0`
      const header = `\x01${blob}\x001\x001\0Ada\0ada@example.com\0move\0\x03\0\n`
      return parseLog(header + Array.from({ length: files }, (_, i) => change(i)).join('')).unsure
    }
    expect(log(5000)).toEqual(new Set())
    expect(log(5001)).toEqual(new Set([0]))
  })

  fixtureTest('keep an edit that another branch made under the old name', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'a.md': page('a') } },
      { day: 3, branch: 'fix', write: { 'a.md': page('a', 'fixed') } },
      { day: 2, move: [['a.md', 'b.md']] },
      { day: 4, merge: 'fix', write: { 'b.md': page('a', 'fixed') } }
    ])
    expect(await ask(fixture.dir).subjects('b.md')).toEqual(['day 3', 'day 2', 'day 1'])
  })

  fixtureTest('agree with git on histories made at random', async ({ fixture }) => {
    let seed = 20261230
    const random = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return Math.floor((seed / 2 ** 32) * n)
    }
    const steps: Step[] = []
    const files = new Map<string, string>()
    // What each file went through, and each deleted one, which may come back.
    const past = new Map<string, string[]>()
    let made = 0
    for (let n = 1; n <= 250; n++) {
      const step: Step = { day: n, message: `c${n}` }
      const paths = [...files.keys()]
      const pick = (): string => paths[random(paths.length)]!
      const edited = (text: string): string =>
        text.replace(new RegExp(`line ${random(12)}.*`), m => `${m.slice(0, 7)} ${n}`)
      const free = (): string => {
        for (;;) {
          const path = `d${random(3)}/f${random(12)}.${random(4) ? 'md' : 'mdx'}`
          if (!files.has(path)) return path
        }
      }
      const what = paths.length < 5 ? 0 : random(10)
      if (what < 2) {
        const path = free()
        step.write = { [path]: page(`file${++made}`) }
        past.set(path, [`c${n}`, ...(past.get(path) ?? [])])
      } else if (what < 6) {
        const path = pick()
        step.write = { [path]: edited(files.get(path)!) }
        past.set(path, [`c${n}`, ...past.get(path)!])
      } else if (what < 9) {
        const [from, to] = [pick(), free()]
        step.move = [[from, to]]
        if (random(2)) step.write = { [to]: edited(files.get(from)!) }
        files.set(to, files.get(from)!)
        files.delete(from)
        past.set(to, [`c${n}`, ...past.get(from)!])
        past.delete(from)
      } else {
        const path = pick()
        step.remove = [path]
        files.delete(path)
      }
      for (const [path, text] of Object.entries(step.write ?? {})) files.set(path, text)
      steps.push(step)
    }
    repository(fixture.dir, steps)
    const { subjects } = ask(fixture.dir)
    let renames = 0
    let reused = 0
    for (const path of files.keys()) {
      const log = git(
        fixture.dir,
        'log',
        '--follow',
        '--diff-filter=AMR',
        '--name-status',
        '--format=%s',
        '--',
        path
      )
      renames += log.match(/^R\d/gm)?.length ?? 0
      const expected = past.get(path)!
      expect({ path, commits: await subjects(path) }).toEqual({ path, commits: expected })
      // Git goes on from a new file to the one that had its name before.
      const followed = log.match(/^c\d+$/gm)!
      expect(followed.slice(0, expected.length)).toEqual(expected)
      if (followed.length > expected.length) reused++
    }
    // Or it would have compared the easy part only.
    expect(renames).toBeGreaterThan(20)
    expect(reused).toBeGreaterThan(0)
  })
})

describe('merges', () => {
  fixtureTest('count when they made what no side had', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'a.md': page('a') } },
      { day: 2, branch: 'fix', by: 'Bob <bob@example.com>', write: { 'a.md': page('a', 'fix') } },
      { day: 3, write: { 'a.md': page('a', 'main') } },
      {
        day: 6,
        by: 'Merger <m@example.com>',
        merge: 'fix',
        write: { 'a.md': page('a', 'main and fix'), 'new.md': page('new') }
      }
    ])
    const { info, subjects } = ask(fixture.dir)
    expect(await subjects('a.md')).toEqual(['day 6', 'day 3', 'day 2', 'day 1'])
    // Merging is not writing, except for a file that nobody else wrote.
    expect(await info('a.md')).toEqual({
      created: day(1),
      updated: day(6),
      authors: [
        { name: 'Ada', commits: 2 },
        { name: 'Bob', commits: 1 }
      ]
    })
    // This one was taken for a file that is not committed.
    expect(await info('new.md')).toEqual({
      created: day(6),
      updated: day(6),
      authors: [{ name: 'Merger', commits: 1 }]
    })
  })

  fixtureTest('leave out an edit they threw away', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'a.md': page('a'), 'b.md': page('b') } },
      { day: 5, branch: 'fix', write: { 'a.md': page('a', 'fix'), 'b.md': page('b', 'fix') } },
      { day: 3, write: { 'a.md': page('a', 'main') } },
      { day: 6, merge: 'fix', write: { 'a.md': page('a', 'main'), 'b.md': page('b', 'fix') } }
    ])
    const { subjects } = ask(fixture.dir)
    expect(await subjects('a.md')).toEqual(['day 3', 'day 1'])
    expect(await subjects('b.md')).toEqual(['day 5', 'day 1'])
  })

  fixtureTest('bring in another repository, as git subtree does', async ({ fixture }) => {
    const lib = { branch: 'lib', orphan: true, by: 'Bob <bob@example.com>' }
    repository(fixture.dir, [
      { day: 2, write: { 'README.md': page('ours') } },
      { day: 1, ...lib, write: { 'README.md': page('theirs') } },
      { day: 4, ...lib, write: { 'README.md': page('theirs', 'edit') } },
      { day: 5, merge: 'lib', write: { 'lib/README.md': page('theirs', 'edit') } },
      // And its later commits, as `git subtree pull` does.
      { day: 7, ...lib, write: { 'README.md': page('theirs', 'edit again') } },
      { day: 8, merge: 'lib', write: { 'lib/README.md': page('theirs', 'edit again') } }
    ])
    const { info } = ask(fixture.dir)
    expect(await info('lib/README.md')).toEqual({
      created: day(1),
      updated: day(7),
      authors: [{ name: 'Bob', commits: 3 }]
    })
    // Of the same name there, and another file.
    expect(await info('README.md')).toEqual({
      created: day(2),
      updated: day(2),
      authors: [{ name: 'Ada', commits: 1 }]
    })
  })

  fixtureTest('agree with git on histories made at random', async ({ fixture }) => {
    let seed = 20261230
    const random = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return Math.floor((seed / 2 ** 32) * n)
    }
    const names = Array.from({ length: 8 }, (_, i) => `f${i}.md`)
    const steps: Step[] = [
      { day: 1, message: 'c1', write: Object.fromEntries(names.map(name => [name, page(name)])) }
    ]
    const main = new Map(names.map(name => [name, page(name)]))
    const edit = (step: Step, files: Map<string, string>): void => {
      const name = names[random(names.length)]!
      files.set(name, page(name, step.message))
      step.write = { [name]: files.get(name)! }
      steps.push(step)
    }
    let n = 1
    for (let round = 0; round < 40; round++) {
      const branch = `b${round}`
      const side = new Map(main)
      const base = new Map(main)
      for (let k = random(3); k >= 0; k--) edit({ day: ++n, message: `c${n}`, branch }, side)
      for (let k = random(3); k > 0; k--) edit({ day: ++n, message: `c${n}` }, main)
      const merge: Step = { day: ++n, message: `c${n}`, merge: branch, write: {} }
      for (const name of names) {
        const [ours, theirs] = [main.get(name)!, side.get(name)!]
        if (theirs === base.get(name)) continue
        // Changed on one side, or on both and then solved in one of three ways.
        const both = [ours, theirs, page(name, merge.message)]
        main.set(name, ours === base.get(name) ? theirs : both[random(3)]!)
        merge.write![name] = main.get(name)!
      }
      steps.push(merge)
    }
    repository(fixture.dir, steps)
    const { subjects } = ask(fixture.dir)
    for (const path of names) {
      const expected = git(fixture.dir, 'log', '--date-order', '--format=%s', '--', path).split(
        '\n'
      )
      expect({ path, commits: await subjects(path) }).toEqual({ path, commits: expected })
    }
    // Or no merge was of the hard kind.
    const merges = git(fixture.dir, 'log', '--merges', '--format=%s', '--', ...names).split('\n')
    expect(merges.length).toBeGreaterThan(5)
  })
})

describe('where a file is', () => {
  fixtureTest('may be spelled in any way', async ({ fixture }) => {
    const paths = [
      'with space.md',
      'tab\there.md',
      'été/日本語.md',
      '"quoted".MD',
      'b[1].md',
      'odd.m[d]'
    ]
    if (process.platform !== 'win32') paths.push('new\nline.md', 'back\\slash.md', '-n.md', 'M.md')
    const possible = paths.filter(p => process.platform !== 'win32' || !/["\t]/.test(p))
    repository(fixture.dir, [
      { day: 1, write: Object.fromEntries(possible.map(path => [path, page(path)])) },
      { day: 2, write: Object.fromEntries(possible.map(path => [path, page(path, 'x')])) }
    ])
    const { subjects } = ask(fixture.dir)
    for (const path of possible)
      expect([path, await subjects(path)]).toEqual([path, ['day 2', 'day 1']])
  })

  fixtureTest('may differ in case from what git has', async ({ fixture }) => {
    repository(fixture.dir, [{ day: 1, write: { 'Post.md': 'a' } }])
    renameSync(join(fixture.dir, 'Post.md'), join(fixture.dir, 'post.md'))
    // Git calls this clean on macOS and Windows, so there is nothing to commit.
    const same = existsSync(join(fixture.dir, 'POST.md'))
    expect(git(fixture.dir, 'status', '--porcelain') === '').toBe(same)
    expect((await ask(fixture.dir).info('post.md')).created).toEqual(same ? day(1) : undefined)
  })

  fixtureTest('may be a submodule, a worktree or behind a link', async ({ fixture }) => {
    const other = join(fixture.dir, 'other')
    repository(other, [{ day: 1, write: { 'a.md': 'a' } }])
    const main = join(fixture.dir, 'main')
    repository(main, [{ day: 2, write: { 'b.md': 'b', 'sub/c.md': 'c' } }])
    git(main, 'submodule', '--quiet', 'add', pathToFileURL(other).href, 'docs')
    git(main, 'worktree', 'add', '-q', '../tree', '-b', 'tree')
    // The build of the outer project, started from a hook of its own.
    vi.stubEnv('GIT_DIR', join(main, '.git'))
    vi.stubEnv('GIT_INDEX_FILE', join(main, '.git/index'))
    const { info } = ask(fixture.dir)
    expect((await info('main/docs/a.md')).created).toEqual(day(1))
    expect((await info('tree/b.md')).created).toEqual(day(2))
    if (process.platform === 'win32') return
    symlinkSync(join(main, 'docs'), join(fixture.dir, 'link'))
    symlinkSync(join(main, 'sub'), join(fixture.dir, 'inside'))
    expect((await info('link/a.md')).created).toEqual(day(1))
    expect((await info('inside/c.md')).created).toEqual(day(2))
  })

  fixtureTest('is asked for with nobody else’s settings', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'a.md': page('a') } },
      { day: 2, move: [['a.md', 'b.md']] }
    ])
    const settings = {
      'log.showRoot': 'false',
      'log.showSignature': 'true',
      'log.date': 'relative',
      'diff.renames': 'false',
      'diff.noprefix': 'true',
      'color.ui': 'always',
      'format.pretty': 'oneline',
      'i18n.logOutputEncoding': 'latin1'
    }
    for (const [key, value] of Object.entries(settings)) git(fixture.dir, 'config', key, value)
    expect(await ask(fixture.dir).subjects('b.md')).toEqual(['day 2', 'day 1'])
  })
})

describe('a history that is not all here', () => {
  const steps: Step[] = [
    { day: 1, write: { 'old.md': page('old'), 'edited.md': page('edited') } },
    { day: 2, write: { 'x.md': 'x' } },
    { day: 3, by: 'Bob <bob@example.com>', write: { 'edited.md': page('edited', 'more') } },
    { day: 4, write: { 'new.md': page('new') } }
  ]
  const shallow = (dir: string, depth: number) => {
    const from = join(dir, 'from')
    repository(from, steps)
    git(dir, 'clone', '-q', `--depth=${depth}`, pathToFileURL(from).href, 'to')
    return join(dir, 'to')
  }

  fixtureTest('gives the dates it is sure of, and no others', async ({ fixture }) => {
    const { info, warnings } = ask(shallow(fixture.dir, 3))
    // As git alone has it, every file was made on day 2, by Ada.
    expect(await info('old.md')).toEqual(nobody)
    expect(await info('x.md')).toEqual(nobody)
    expect(await info('edited.md')).toEqual({
      created: undefined,
      updated: day(3),
      authors: [{ name: 'Bob', commits: 1 }]
    })
    expect(await info('new.md')).toMatchObject({ created: day(4), updated: day(4) })
    expect(warnings).toEqual([expect.stringMatching(/shallow clone.*undefined.*fetch-depth: 0/)])
  })

  fixtureTest('knows nothing at all from one commit', async ({ fixture }) => {
    const { info } = ask(shallow(fixture.dir, 1))
    for (const path of ['old.md', 'edited.md', 'new.md']) expect(await info(path)).toEqual(nobody)
  })

  fixtureTest('does not trust an edit that a hidden one may follow', async ({ fixture }) => {
    // Three commits deep, day 3 is whole and day 4 is where main was cut off.
    // Git shows day 4 as having made every file, so it could be left out as
    // unknown, and day 3 taken for the last change. That was day 4.
    const from = join(fixture.dir, 'from')
    repository(from, [
      { day: 1, write: { 'a.md': page('a') } },
      { day: 2, branch: 'side', write: { 'x.txt': 'x' } },
      { day: 3, branch: 'side', write: { 'a.md': page('a', 'side') } },
      { day: 4, write: { 'a.md': page('main') } },
      { day: 5, write: { 'y.txt': 'y' } },
      { day: 6, merge: 'side', write: { 'a.md': page('main', 'side') } }
    ])
    git(fixture.dir, 'clone', '-q', '--depth=3', pathToFileURL(from).href, 'to')
    // The merge itself is newer than both, so leave it out.
    const ignore: GitOptions['ignore'] = ({ subject }) => subject === 'day 6'
    expect((await ask(from, { ignore }).info('a.md')).updated).toEqual(day(4))
    const cut = ask(join(fixture.dir, 'to'), { ignore })
    expect(await cut.subjects('a.md')).toEqual(['day 3'])
    expect((await cut.info('a.md')).updated).toBeUndefined()
    expect((await ask(join(fixture.dir, 'to')).info('a.md')).updated).toEqual(day(6))
  })

  fixtureTest('does not call a moved file new in a partial clone', async ({ fixture }) => {
    const from = join(fixture.dir, 'from')
    repository(from, [
      { day: 1, write: { 'a.md': page('a'), 'c.md': page('c') } },
      { day: 2, move: [['a.md', 'b.md']], write: { 'b.md': page('a', 'edit') } },
      { day: 3, move: [['c.md', 'd.md']] },
      { day: 4, write: { 'new.md': page('new') } }
    ])
    git(from, 'config', 'uploadpack.allowFilter', 'true')
    git(fixture.dir, 'clone', '-q', '--filter=blob:none', pathToFileURL(from).href, 'to')
    // Asking the server for the contents, commit by commit, would take minutes.
    git(join(fixture.dir, 'to'), 'remote', 'set-url', 'origin', 'file:///nowhere')
    const { info, warnings } = ask(join(fixture.dir, 'to'))
    expect(await info('d.md')).toMatchObject({ created: day(1), updated: day(3) })
    expect(await info('new.md')).toMatchObject({ created: day(4), updated: day(4) })
    expect(warnings).toEqual([])
    expect(await info('b.md')).toMatchObject({ created: undefined, updated: day(2) })
    expect(warnings).toEqual([expect.stringContaining('partial clone')])
  })

  fixtureTest('is right as soon as it is fetched', async ({ fixture }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const dir = shallow(fixture.dir, 1)
      expect(await ask(dir).info('old.md')).toEqual(nobody)
      git(dir, 'fetch', '-q', '--unshallow')
      vi.setSystemTime(Date.now() + 10_000)
      expect((await ask(dir).info('old.md')).created).toEqual(day(1))
      // And a commit made while a dev server runs is seen as well.
      commit(dir, [{ day: 8, write: { 'old.md': page('old', 'x') } }])
      vi.setSystemTime(Date.now() + 10_000)
      expect((await ask(dir).info('old.md')).updated).toEqual(day(8))
    } finally {
      vi.useRealTimers()
    }
  })

  fixtureTest('can fail the build, or be left at that', async ({ fixture }) => {
    const dir = shallow(fixture.dir, 1)
    const error = await ask(dir, { onIncomplete: 'fail' })
      .info('old.md')
      .catch((e: Error) => e)
    expect(error).toMatchObject({
      message: expect.stringContaining('shallow clone'),
      hint: expect.stringContaining('fetch-depth: 0')
    })
    const quiet = ask(dir, { onIncomplete: 'ignore' })
    expect(await quiet.info('old.md')).toEqual(nobody)
    expect(quiet.warnings).toEqual([])
  })

  fixtureTest('says so without a repository, or without git', async ({ fixture }) => {
    write(fixture.dir, 'a.md', 'a')
    const outside = ask(fixture.dir)
    expect(await outside.info('a.md')).toEqual(nobody)
    expect(outside.warnings).toEqual([expect.stringContaining('not in a git repository')])

    repository(join(fixture.dir, 'repo'), [{ day: 1, write: { 'a.md': 'a' } }])
    vi.stubEnv('PATH', join(fixture.dir, 'nothing'))
    const without = ask(fixture.dir)
    expect(await without.info('repo/a.md')).toEqual(nobody)
    expect(without.warnings).toEqual([expect.stringContaining('git is not installed')])

    if (process.platform === 'win32') return
    // As in a container where the checkout belongs to another user.
    const refusing = write(
      fixture.dir,
      'bin/git',
      `#!/bin/sh\necho "fatal: detected dubious ownership" >&2\nexit 128\n`
    )
    chmodSync(refusing, 0o755)
    vi.stubEnv('PATH', `${join(fixture.dir, 'bin')}${delimiter}/bin:/usr/bin`)
    repository(join(fixture.dir, 'second'), [{ day: 1, write: { 'a.md': 'a' } }])
    const refused = ask(fixture.dir)
    expect(await refused.info('second/a.md')).toEqual(nobody)
    expect(refused.warnings).toEqual([expect.stringContaining('dubious ownership')])
  })
})

fixtureTest('git failing once is not remembered', async ({ fixture }) => {
  if (process.platform === 'win32') return
  const dir = join(fixture.dir, 'repo')
  repository(dir, [{ day: 1, write: { 'a.md': 'a' } }])
  // As when a dev server is out of processes for a moment.
  const real = process.env['PATH']!
  const failing = write(
    fixture.dir,
    'bin/git',
    `#!/bin/sh\ncase "$*" in *--date-order*) echo "fatal: try again" >&2; exit 128;; esac\nPATH='${real}' exec git "$@"\n`
  )
  chmodSync(failing, 0o755)
  vi.stubEnv('PATH', `${join(fixture.dir, 'bin')}${delimiter}${real}`)
  const { info, warnings } = ask(dir)
  expect(await info('a.md')).toEqual(nobody)
  expect(warnings).toEqual([expect.stringContaining('try again')])
  vi.unstubAllEnvs()
  expect((await info('a.md')).created).toEqual(day(1))
})

describe('in a build', () => {
  const setup = (options = '') =>
    CONFIG(`import { gitInfo } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href)}
const posts = defineCollection({
  directory: 'content', include: '*.md', schema: z.object({ title: z.string() }),
  index: ['title', 'created', 'updated', 'authors'],
  transform: async (doc, ctx) => ({ ...doc, ...(await gitInfo(ctx${options})) })
})
export default defineConfig({ collections: { posts } })`)
  const doc = (title: string) => `---\ntitle: ${title}\n---\n`

  fixtureTest('the dates reach the page', async ({ fixture }) => {
    repository(fixture.dir, [
      { day: 1, write: { 'content/a.md': doc('A'), 'contentmap.config.ts': setup() } },
      { day: 2, write: { 'content/a.md': doc('AA') } }
    ])
    expect((await createBuilder({ root: fixture.dir }).build()).diagnostics).toEqual([])
    const { posts } = await importGenerated(fixture)
    expect(posts.all()).toEqual([
      expect.objectContaining({
        title: 'AA',
        created: day(1),
        updated: day(2),
        authors: [{ name: 'Ada', commits: 2 }]
      })
    ])
  })

  fixtureTest('a shallow clone is warned about once, or fails', async ({ fixture }) => {
    const from = join(fixture.dir, 'from')
    const files = Object.fromEntries(['a', 'b', 'c'].map(n => [`content/${n}.md`, doc(n)]))
    repository(from, [
      { day: 1, write: { ...files, 'contentmap.config.ts': setup() } },
      { day: 2, write: { 'x.txt': 'x' } }
    ])
    git(fixture.dir, 'clone', '-q', '--depth=1', pathToFileURL(from).href, 'to')
    const root = join(fixture.dir, 'to')
    const warnings: string[] = []
    const builder = createBuilder({ root })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') warnings.push(event.message)
    })
    const loose = await builder.build()
    expect(loose).toMatchObject({ documents: 3, errors: 0 })
    expect(warnings.filter(w => w.includes('shallow clone'))).toHaveLength(1)

    write(root, 'contentmap.config.ts', setup(", { onIncomplete: 'fail' }"))
    const strict = await createBuilder({ root }).build()
    expect(strict.errors).toBe(3)
    expect(strict.diagnostics[0]).toMatchObject({
      message: expect.stringContaining('shallow clone'),
      hint: expect.stringContaining('fetch-depth: 0')
    })
  })
})
