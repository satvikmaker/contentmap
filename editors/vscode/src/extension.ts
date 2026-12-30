import {
  commands,
  window,
  workspace,
  type ExtensionContext,
  type TextDocumentChangeEvent
} from 'vscode'
import { CompletionRequest, LanguageClient, TransportKind } from 'vscode-languageclient/node'

let client: LanguageClient | undefined

export async function activate(context: ExtensionContext): Promise<void> {
  const module = context.asAbsolutePath('dist/server.mjs')
  client = new LanguageClient(
    'contentmap',
    'contentmap',
    { module, transport: TransportKind.ipc },
    {
      documentSelector: [
        { scheme: 'file', language: 'markdown' },
        { scheme: 'file', language: 'mdx' },
        // Without an MDX extension, an .mdx file is plain text.
        { scheme: 'file', pattern: '**/*.mdx' }
      ]
    }
  )
  context.subscriptions.push(
    commands.registerCommand('contentmap.restart', async () => await client?.restart()),
    workspace.onDidChangeTextDocument(event => void suggest(event))
  )
  await client.start()
}

export async function deactivate(): Promise<void> {
  await client?.stop()
}

/**
 * Open the list when a word is started in frontmatter.
 *
 * VS Code suggests nothing while typing in Markdown, by a default of its own,
 * and does not ask for a letter named as a trigger either. Changing that
 * default would suggest words in all prose, so only the places where contentmap
 * has something to offer are helped along.
 */
async function suggest({ document, contentChanges }: TextDocumentChangeEvent): Promise<void> {
  const [change, ...others] = contentChanges
  if (!client?.isRunning() || !change || others.length > 0) return
  if (document.uri.scheme !== 'file' || !/\.mdx?$/i.test(document.fileName)) return
  // The first letter of a word. The list then narrows down by itself.
  const { line, character } = change.range.start
  if (line === 0 || !/^\p{L}$/u.test(change.text)) return
  if (/[\p{L}\p{N}_-]$/u.test(document.lineAt(line).text.slice(0, character))) return
  if (!/^\ufeff?---[ \t]*$/.test(document.lineAt(0).text)) return

  const contentmap = workspace.getConfiguration('contentmap', document)
  if (!contentmap.get<boolean>('suggestWhileTyping', true)) return
  // Somebody who has turned suggestions on for Markdown gets them already.
  const own = workspace.getConfiguration('editor', document).get<unknown>('quickSuggestions')
  const other = typeof own === 'object' && own !== null ? (own as { other?: unknown }).other : own
  if (other !== 'off' && other !== false) return

  const position = { line, character: character + 1 }
  const found = await client
    .sendRequest(CompletionRequest.type, {
      textDocument: { uri: client.code2ProtocolConverter.asUri(document.uri) },
      position
    })
    .catch(() => null)
  const items = Array.isArray(found) ? found : (found?.items ?? [])
  if (items.length === 0 || window.activeTextEditor?.document !== document) return
  // `auto`: as if VS Code had opened it, so without a "No suggestions" box.
  await commands.executeCommand('editor.action.triggerSuggest', { auto: true })
}
