# @contentmap/language-server

Completion, hover and checks for the frontmatter of Markdown and MDX, from the
schemas in your `contentmap.config.ts`, in any editor that speaks the
[Language Server Protocol](https://microsoft.github.io/language-server-protocol/).

```bash
npm install -D @contentmap/language-server
```

VS Code has an extension around this server, in
[`editors/vscode`](https://github.com/satvikmaker/contentmap/tree/main/editors/vscode).
Any other editor starts it with

```bash
npx @contentmap/language-server --stdio
```

**Neovim** 0.11 or later:

```lua
-- Neovim has no filetype for .mdx files of its own.
vim.filetype.add({ extension = { mdx = 'mdx' } })
vim.lsp.config('contentmap', {
  cmd = { 'npx', '@contentmap/language-server', '--stdio' },
  filetypes = { 'markdown', 'mdx' },
  root_markers = { 'contentmap.config.ts', '.contentmap', '.git' }
})
vim.lsp.enable('contentmap')
```

**Helix**, in `languages.toml`:

```toml
[language-server.contentmap]
command = "npx"
args = ["@contentmap/language-server", "--stdio"]

[[language]]
name = "markdown"
language-servers = ["marksman", "contentmap"]
```

## What it does

- Completes field names and the values a field accepts, also while the closing
  `---` is still missing. In an empty file it offers the whole block, with every
  required field.
- Shows what the schema says of a field.
- Marks what the build would refuse or drop, with the severity your
  `onValidationError` and `onUnknownField` give it, and renames a misspelt field.

It reads `.contentmap/json-schema`, which every build writes, so run
`contentmap build` or your dev server once. A later build is picked up at once.
It never runs your config and never uses the network.

The validator has to be able to describe itself as JSON Schema: zod from 4.2 and
arktype from 2.1.28 can. A field JSON has no type for, such as a date, is offered
and accepts anything here; the build still checks it. A field that is converted
first, as by `z.coerce.number()`, is marked here for a value the build accepts.
YAML frontmatter only, not TOML or JSON.

[Documentation](https://satvikmaker.github.io/contentmap/docs/packages/language-server/)

MIT
