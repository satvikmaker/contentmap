# @contentmap/language-server

## 2.0.0

### Minor Changes

- ac1349c: New package `@contentmap/language-server`: completion, hover and checks for the frontmatter of Markdown and MDX files, from the schemas in your config, in any editor that speaks the Language Server Protocol. A VS Code extension around it is in `editors/vscode`.

  - It offers the fields a document does not have yet and the values a field accepts, and in an empty file the whole block with every required field.
  - It marks what the build would refuse or drop, as strictly as your `onValidationError` and `onUnknownField` say, and renames a misspelt field.
  - It never runs your config: each build now also writes `.contentmap/json-schema/schema-map.json`, which says which files each schema is for.
