import { fileURLToPath } from 'node:url'
import {
  CodeActionKind,
  createConnection,
  DidChangeWatchedFilesNotification,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  type Connection
} from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { Projects } from './projects.ts'
import { Frontmatter, withoutSnippets } from './service.ts'

/** After the last key pressed, before the document is checked. */
const CHECK_AFTER_MS = 200

/**
 * Serve the Language Server Protocol, on the connection given or the one the
 * command line names (`--stdio`, `--node-ipc`, `--socket=<port>`).
 */
export function startServer(connection: Connection = createConnection(ProposedFeatures.all)): void {
  const documents = new TextDocuments(TextDocument)
  const projects = new Projects()
  const frontmatter = new Frontmatter(projects)
  const pending = new Map<string, NodeJS.Timeout>()
  let folders: string[] = []
  let watches = false
  let followsFolders = false
  let snippets = false

  /** An answer, or none: an editor shows a failed request as an error box. */
  const answer = async <T>(what: string, work: () => Promise<T>, otherwise: T): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      connection.console.error(
        `${what}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
      )
      return otherwise
    }
  }

  const check = (uri: string): void => {
    clearTimeout(pending.get(uri))
    pending.set(
      uri,
      setTimeout(() => {
        pending.delete(uri)
        const document = documents.get(uri)
        if (!document) return
        const { version } = document
        void answer('check', () => frontmatter.check(document), []).then(diagnostics => {
          // Typed in since: a later check is on its way with the newer text.
          if (documents.get(uri)?.version !== version) return
          void connection.sendDiagnostics({ uri, version, diagnostics })
        })
      }, CHECK_AFTER_MS)
    )
  }
  const checkAll = (): void => {
    for (const uri of documents.keys()) check(uri)
  }

  const pathOf = (uri: string): string[] => (uri.startsWith('file:') ? [fileURLToPath(uri)] : [])

  connection.onInitialize(params => {
    const { workspace, textDocument } = params.capabilities
    snippets = textDocument?.completion?.completionItem?.snippetSupport === true
    watches = workspace?.didChangeWatchedFiles?.dynamicRegistration === true
    followsFolders = workspace?.workspaceFolders === true
    folders = (
      params.workspaceFolders?.map(folder => folder.uri) ?? (params.rootUri ? [params.rootUri] : [])
    ).flatMap(pathOf)
    projects.setFolders(folders)
    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        // A space after a colon and a dash in a list are where a value starts.
        completionProvider: {
          triggerCharacters: ['-', ' ', ':']
        },
        hoverProvider: true,
        codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
        workspace: { workspaceFolders: { supported: true, changeNotifications: true } }
      },
      serverInfo: { name: 'contentmap' }
    }
  })

  connection.onInitialized(() => {
    if (watches) {
      // A rebuild after a schema change checks the open documents again.
      void connection.client.register(DidChangeWatchedFilesNotification.type, {
        watchers: [{ globPattern: '**/json-schema/*.json' }]
      })
    }
    if (followsFolders) {
      connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
        const gone = new Set(removed.flatMap(folder => pathOf(folder.uri)))
        folders = [
          ...folders.filter(folder => !gone.has(folder)),
          ...added.flatMap(folder => pathOf(folder.uri))
        ]
        projects.setFolders(folders)
        checkAll()
      })
    }
  })

  connection.onDidChangeWatchedFiles(() => {
    projects.rescan()
    checkAll()
  })

  documents.onDidChangeContent(({ document }) => check(document.uri))
  documents.onDidClose(({ document }) => {
    clearTimeout(pending.get(document.uri))
    pending.delete(document.uri)
    void connection.sendDiagnostics({ uri: document.uri, diagnostics: [] })
  })

  connection.onCompletion(async ({ textDocument, position }) => {
    const document = documents.get(textDocument.uri)
    if (!document) return []
    const items = await answer('completion', () => frontmatter.complete(document, position), [])
    return snippets ? items : withoutSnippets(items)
  })
  connection.onHover(async ({ textDocument, position }) => {
    const document = documents.get(textDocument.uri)
    if (!document) return null
    return await answer('hover', () => frontmatter.hover(document, position), null)
  })
  connection.onCodeAction(({ textDocument, context }) =>
    frontmatter.fixes(textDocument.uri, context.diagnostics)
  )

  documents.listen(connection)
  connection.listen()
}
