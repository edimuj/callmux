# Contributing

Use conventional commit subjects with `feat:`, `fix:`, `docs:`, `test:`, `ci:`,
`chore:`, `refactor:`, or `perf:`. Mark a breaking change with `!` in the
subject or a `BREAKING CHANGE:` footer in the commit body.

Examples:

- `feat: add tool discovery`
- `fix: reject ambiguous tool names`
- `feat!: change the default tool response`

A change to default behavior, such as what a tool returns by default, counts as
breaking for release notes. Mark it as breaking or record it in
`scripts/release-notes.json` as described in [the release guide](docs/releasing.md).

Run `npm test` before delivering changes.

This repository is public. Tracked files, commit messages, and branch names
must not contain personal names, private host names, or internal tooling names.

See [the release guide](docs/releasing.md) for the release flow.
