import { defineDocumentType, makeSource } from 'contentlayer/source-files'

// The original package, not the contentlayer2 fork. The DSL is the same, so
// it is translated the same way, but the codemod has to say which one it found:
// the report and the Remove line both name it.
export const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: 'posts/**/*.md',
  fields: {
    title: { type: 'string', required: true }
  },
  computedFields: {
    slug: { type: 'string', resolve: doc => doc._raw.flattenedPath }
  }
}))

export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
