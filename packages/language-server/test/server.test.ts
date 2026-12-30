import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CodeActionRequest,
  CompletionRequest,
  createProtocolConnection,
  DidChangeTextDocumentNotification,
  DidChangeWatchedFilesNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  HoverRequest,
  InsertTextFormat,
  InitializedNotification,
  InitializeRequest,
  PublishDiagnosticsNotification,
  RegistrationRequest,
  ShutdownRequest,
  ExitNotification,
  StreamMessageReader,
  StreamMessageWriter,
  type CompletionItem,
  type PublishDiagnosticsParams
} from 'vscode-languageserver/node'
import { expect } from 'vitest'
import { createBuilder } from '../../contentmap/src/builder.ts'
import { CONFIG, fixtureTest } from '../../contentmap/test/helpers.ts'

const CONFIG_WITH = (fields: string) =>
  CONFIG(`export default defineConfig({ collections: { posts: defineCollection({
    directory: 'my content', include: '**/*.md', schema: z.object({ ${fields} })
  }) } })`)

/**
 * The server as an editor runs it: its own process, spoken to over stdio.
 * Nothing but the protocol may reach stdout, or the editor drops the server.
 */
fixtureTest('answers an editor over stdio', async ({ fixture }) => {
  await fixture.write('contentmap.config.ts', CONFIG_WITH("kind: z.enum(['post', 'note'])"))
  await createBuilder({ root: fixture.dir }).build()

  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', resolve(import.meta.dirname, '../src/cli.ts'), '--stdio'],
    { stdio: 'pipe' }
  )
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const editor = createProtocolConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin)
  )
  const waiting: ((params: PublishDiagnosticsParams) => void)[] = []
  editor.onNotification(PublishDiagnosticsNotification.type, params => waiting.shift()?.(params))
  const published = async () =>
    await new Promise<PublishDiagnosticsParams>(done => waiting.push(done))
  const watched: string[] = []
  editor.onRequest(RegistrationRequest.type, ({ registrations }) => {
    watched.push(...registrations.map(r => r.method))
  })
  editor.listen()

  try {
    const { capabilities } = await editor.sendRequest(InitializeRequest.type, {
      processId: process.pid,
      rootUri: null,
      workspaceFolders: [{ uri: pathToFileURL(fixture.dir).href, name: 'site' }],
      capabilities: { workspace: { didChangeWatchedFiles: { dynamicRegistration: true } } }
    })
    expect(capabilities).toMatchObject({ hoverProvider: true, completionProvider: {} })
    await editor.sendNotification(InitializedNotification.type, {})

    // A space in the path, which a URI spells %20.
    const uri = pathToFileURL(join(fixture.dir, 'my content/a.md')).href
    let next = published()
    await editor.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri, languageId: 'markdown', version: 1, text: '---\nknid: post\n---\n' }
    })
    const first = await next
    expect(first.version).toBe(1)
    expect(first.diagnostics.map(d => d.message)).toEqual([
      'Missing property "kind".',
      '"knid" is not in the schema and is discarded. Did you mean "kind"?'
    ])
    const actions = await editor.sendRequest(CodeActionRequest.type, {
      textDocument: { uri },
      range: first.diagnostics[1]!.range,
      context: { diagnostics: first.diagnostics }
    })
    expect(actions?.map(a => a.title)).toEqual(['Change to "kind"'])

    next = published()
    await editor.sendNotification(DidChangeTextDocumentNotification.type, {
      textDocument: { uri, version: 2 },
      contentChanges: [
        {
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } },
          text: 'kind: '
        }
      ]
    })
    const position = { line: 1, character: 6 }
    const items = await editor.sendRequest(CompletionRequest.type, {
      textDocument: { uri },
      position
    })
    expect((items as CompletionItem[]).map(i => i.label)).toEqual(['post', 'note'])
    const hover = await editor.sendRequest(HoverRequest.type, {
      textDocument: { uri },
      position: { line: 1, character: 1 }
    })
    expect(JSON.stringify(hover)).toContain('note')
    expect((await next).version).toBe(2)

    // This editor did not say that it knows snippets, so it gets none.
    const empty = pathToFileURL(join(fixture.dir, 'my content/new.md')).href
    await editor.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: empty, languageId: 'markdown', version: 1, text: '---' }
    })
    const [block] = (await editor.sendRequest(CompletionRequest.type, {
      textDocument: { uri: empty },
      position: { line: 0, character: 3 }
    })) as CompletionItem[]
    expect(block).toMatchObject({
      insertTextFormat: InsertTextFormat.PlainText,
      textEdit: { newText: '---\nkind: \n---\n\n' }
    })
    next = published()
    await editor.sendNotification(DidCloseTextDocumentNotification.type, {
      textDocument: { uri: empty }
    })
    await next

    // A rebuild changes the schema: the open document is checked anew.
    expect(watched).toEqual(['workspace/didChangeWatchedFiles'])
    await fixture.write('contentmap.config.ts', CONFIG_WITH('kind: z.unknown()'))
    await createBuilder({ root: fixture.dir }).build()
    next = published()
    await editor.sendNotification(DidChangeWatchedFilesNotification.type, { changes: [] })
    expect((await next).diagnostics).toEqual([])

    next = published()
    await editor.sendNotification(DidCloseTextDocumentNotification.type, { textDocument: { uri } })
    expect((await next).diagnostics).toEqual([])

    await editor.sendRequest(ShutdownRequest.type)
    const exit = once(child, 'exit')
    await editor.sendNotification(ExitNotification.type)
    expect(await exit).toEqual([0, null])
    expect(stderr.replace(/^.*(ExperimentalWarning|--trace-warnings).*$/gm, '').trim()).toBe('')
  } finally {
    editor.dispose()
    child.kill()
  }
})
