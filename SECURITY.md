# Security policy

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through GitHub: [**Report a vulnerability**](https://github.com/satvikmaker/contentmap/security/advisories/new). Only you and the maintainer can see the report.

Include the package and version, what an attacker can do, and the smallest project that shows it. If the report is confirmed, the fix is released first and the advisory published after it, with credit to you unless you'd rather not be named.

## Supported versions

All packages share one version number. Security fixes go into the newest release. Older releases are not patched separately: patch and minor releases don't break existing code, so upgrading is the fix. From 1.x, the [upgrade guide](https://satvikmaker.github.io/contentmap/docs/project/upgrading-to-2/) lists the few things to change.

## What counts

contentmap runs at build time, on your machine or in CI. Your config is code and runs with your permissions, like any build tool's. Content is data, and these are vulnerabilities if content or a remote record can cause them:

- a path in a document or record that makes the build read or write files outside the project root and the directories you configured;
- code from a Markdown, YAML or JSON file running during the build;
- a credential reaching the generated output, the cache or the logs, when the build knew it was secret;
- raw HTML surviving [`@contentmap/unified`](https://satvikmaker.github.io/contentmap/docs/packages/unified/) with `allowDangerousHtml` off.

These are documented behaviour, not vulnerabilities:

- `@contentmap/markdown` passes raw HTML through. For content you don't control, see [rendering safely](https://satvikmaker.github.io/contentmap/docs/guides/rendering/).
- MDX is code. Compile only MDX you would run.

An alert about a package contentmap depends on is worth reporting if it reaches people who install contentmap. Alerts about this repository's own toolchain, such as its examples and tests, are already tracked.
