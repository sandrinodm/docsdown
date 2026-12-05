# Security policy

## Supported versions

Security fixes go into the latest published version of docsdown. Upgrade to the newest release before reporting an issue that may already be fixed.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Use [GitHub private vulnerability reporting](https://github.com/sandrinodm/docsdown/security/advisories/new) to share the details with the maintainer.

Include the affected version, the Node.js version and operating system, reproduction steps and the expected impact, with any proof-of-concept input. Do not include real tokens or personal data in the report, and do not access data that does not belong to you.

## Scope

docsdown treats the directory passed to `--output` as its filesystem trust anchor: remote documentation, repository paths, links and manifest content must stay inside it. Most useful are reports where input escapes that directory or abuses it: filesystem traversal, symlink handling, unsafe cleanup of files docsdown does not own, and untrusted Markdown or HTML that makes the CLI write outside the archive. Also in scope: a `GITHUB_TOKEN` sent to a non-GitHub origin or written to output, and input that makes a download hang or take super-linear time.
