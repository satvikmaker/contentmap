// Runs inside VS Code, started by run.mjs.
const assert = require('node:assert/strict')
const { commands, languages, Position, Selection, Uri, window, workspace } = require('vscode')

/** Until `read` gives something, as an editor answers when it is ready. */
async function until(what, read) {
  for (let i = 0; i < 100; i++) {
    const value = await read()
    if (value) return value
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error(`gave up waiting for ${what}`)
}

const open = async file => {
  const uri = Uri.joinPath(workspace.workspaceFolders[0].uri, 'content', file)
  return await window.showTextDocument(await workspace.openTextDocument(uri))
}
/** Type as a person does, letter by letter. */
const type = async text => {
  for (const letter of text) await commands.executeCommand('type', { text: letter })
}

const TESTS = {
  'underlines mistakes in an .mdx file': async () => {
    const { document } = await open('b.mdx')
    const found = await until('problems', () => {
      const list = languages.getDiagnostics(document.uri)
      return list.length > 0 && list
    })
    const messages = found.map(d => d.message).join('\n')
    assert.match(messages, /Incorrect type/)
    assert.match(messages, /"knid" is not in the schema.*Did you mean "kind"/)
    const fixes = await commands.executeCommand(
      'vscode.executeCodeActionProvider',
      document.uri,
      found.find(d => d.message.includes('knid')).range
    )
    assert.ok(fixes.some(f => f.title === 'Change to "kind"'))
  },
  'completes a field and its value while typing in Markdown': async () => {
    const editor = await open('a.md')
    editor.selection = new Selection(new Position(1, 0), new Position(1, 0))
    await type('ki')
    // Nobody asks for the list here: it has to have opened by itself.
    await until('the field', async () => {
      await commands.executeCommand('acceptSelectedSuggestion')
      return editor.document.lineAt(1).text === 'kind: '
    })
    await type('n')
    await until('the value', async () => {
      await commands.executeCommand('acceptSelectedSuggestion')
      return editor.document.lineAt(1).text === 'kind: note'
    })
  },
  'writes the whole block in an empty file': async () => {
    const editor = await open('empty.md')
    await type('---')
    await until('the block', async () => {
      await commands.executeCommand('acceptSelectedSuggestion')
      return editor.document.getText() === '---\ntitle: \nkind: \n---\n\n'
    })
  },
  'suggests nothing in the text below': async () => {
    const editor = await open('a.md')
    // A word the document holds, which VS Code's own guesses would offer.
    const end = new Position(4, 0)
    editor.selection = new Selection(end, end)
    await type('ti')
    await new Promise(done => setTimeout(done, 1000))
    await commands.executeCommand('acceptSelectedSuggestion')
    assert.equal(editor.document.lineAt(4).text, 'ti')
  }
}

exports.run = async () => {
  let failed = 0
  let blurred = false
  window.onDidChangeWindowState(({ focused }) => (blurred ||= !focused))
  for (const [name, test] of Object.entries(TESTS)) {
    blurred = false
    try {
      await test()
      console.log(`ok ${name}`)
    } catch (error) {
      failed++
      // VS Code closes the list then, so click nothing while this runs.
      if (blurred) console.log('# the window lost focus during the next one')
      console.log(`not ok ${name}\n# ${String(error.stack).replaceAll('\n', '\n# ')}`)
    }
  }
  if (failed > 0) throw new Error(`${failed} failed`)
}
