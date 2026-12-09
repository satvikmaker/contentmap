# Release notes

One file per version, `<version>.md`, written for people upgrading — what
changed for them, not which commits landed. The release workflow publishes the
file for the version it just released as that version's GitHub release, and
the website's releases feed reads those releases back from the GitHub API.

Frontmatter:

```yaml
title: Search # the release name, shown after the version
summary: One sentence for feeds and the release history page.
```

Write the file in the same pull request as the changeset version bump. If a
version has no file, `scripts/release-notes.mjs` builds the notes from the
packages' CHANGELOG entries instead, so a release is never published blank.
