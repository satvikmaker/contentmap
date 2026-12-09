import { defineDocumentType, makeSource } from 'contentlayer2/source-files'

export const Post = defineDocumentType(() => ({
  name: 'Post',
  // No contentType: Markdown, contentlayer's default. As `contentType: 'data'`
  // this config built no documents at all in contentlayer2, since a data type
  // reads JSON and YAML, so it described nothing contentlayer did.
  filePathPattern: '**/*.md',
  fields: {
    title: { type: 'string', required: true }
  }
}))

// contentlayer's quiet policy: drop a document that fails validation, and say
// nothing. It was reported as having no equivalent, so the migrated build
// failed on the very document this asked to have skipped.
export default makeSource({
  contentDirPath: 'content',
  documentTypes: [Post],
  onMissingOrIncompatibleData: 'skip-ignore'
})
