# contentmap for VS Code

Completion, hover and checks for the frontmatter of your Markdown and MDX files,
from the schemas in your `contentmap.config.ts`.

- **Fields and values** as you type, required ones first of all: an empty file
  offers the whole block after `---`.
- **What the schema says** of a field when you point at it.
- **Mistakes** underlined where they are, in the build's words: a value the
  schema refuses, a required field that is missing, a misspelt field with a fix.

## Use it

Install the extension and run `contentmap build` or your dev server once. The
build writes what the editor needs to `.contentmap/json-schema`, and each later
build refreshes it.

The schema has to be able to describe itself as JSON Schema: zod from 4.2 and
arktype from 2.1.28 can. Frontmatter in YAML, between `---` lines, is supported;
TOML and JSON frontmatter are not.

| Setting                         | Default |                                                                               |
| ------------------------------- | ------- | ----------------------------------------------------------------------------- |
| `contentmap.suggestWhileTyping` | `true`  | Open the list while typing. When off, press <kbd>Ctrl</kbd>+<kbd>Space</kbd>. |

The extension reads files in your project and nothing else: it does not run your
config, and it does not use the network.

It is a thin wrapper around
[`@contentmap/language-server`](https://github.com/satvikmaker/contentmap/tree/main/packages/language-server),
which works in any editor that speaks the Language Server Protocol.
