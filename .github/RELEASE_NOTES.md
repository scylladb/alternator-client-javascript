# Release notes

Release publication creates generated GitHub notes after signed Git refs and npm
publication are verified. Recovery preserves matching existing notes and assets.
Categories include breaking changes, new features, documentation,
bug fixes, and other changes. Only `omit-from-release-notes` excludes a PR.

The trusted default-branch classifier checks every current and previous rename
path against `.github/labeler.yml`, verifies complete file counts and stable
head/base snapshots, and verifies the actual omission label after labeling.
Support-only documentation, tests, CI and explicitly listed housekeeping files
qualify. Runtime source, npm manifests, build/release tooling, release workflows,
unknown paths and mixed PRs stay visible. Failed classification attempts to remove
the omission label and fails visibly. PR code is never executed.

The classifier accepts a `pull_request` manual input;
ordinary issues and unconfirmed targets never authorize label changes. Per-PR
concurrency serializes classification. Tests cover rename safety, pagination,
races, invalid targets, stale labels, and best-effort cleanup.
