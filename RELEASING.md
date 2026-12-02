# Releasing

The **Release** and **Release dry run** workflows on `main` accept only
`release-version`:

```sh
gh workflow run release-dry-run.yml --ref main -f release-version=v1.1.0
gh workflow run release.yml --ref main -f release-version=v1.1.0
```

Leave the input empty to increment the highest stable root tag's patch version.
For a repository with no stable root tag yet, supply the first version explicitly.
Input and Git tags use `vX.Y.Z`; npm manifests use `X.Y.Z`. Prerelease suffixes
are accepted. An empty input does not reserve the previewed version: use an
explicit version to release the exact preview. Release and preview share one
repository concurrency group. Tag pushes no longer trigger publication.

The dry run has read-only access, no environment, signing secrets, or npm token.
It checks the dispatched source and remote refs, runs release-tooling and normal
build/lint/unit/package/audit/integration gates on an unsigned manifest
preview without commits, tags, pushes, or registry/GitHub publication.

An actual release first validates on a separate runner with read-only access.
Only successful validation permits the `release` environment job. That job repeats
remote-state and environment checks, edits the package and lockfile versions,
signs a release commit and annotated tag, then signs the next patch's `-dev.0`
iteration commit. Only the preparation step receives the private key and
passphrase. Public-only verification checks every new commit, the tag's signature,
name and target, and the clean checkout before an atomic main/tag push.

A separate runner with read-only repository access checks out the verified signed
release, installs dependencies, builds and tests the exact npm tarball, and checks
registry integrity and dist-tag policy. This job has no release environment,
signing secrets, repository write access, or npm OIDC identity. It uploads only
the smoke-tested tarball and exports its SHA512 integrity and immutable artifact ID.

Only an unpublished candidate enables the protected npm publication job. This job
alone receives `id-token: write`; it downloads the exact artifact ID and verifies
its SHA512 digest and package name/version before publication. It installs no
package dependencies and uses `--ignore-scripts` both when installing the pinned
npm CLI and when publishing the verified tarball with provenance. The bootstrap
npm token, when needed, is limited to the publication step.

A further read-only runner waits for matching registry integrity and tests
installation from npm without publication credentials or OIDC. Stable versions
use `latest`; prereleases use `next`. GitHub releases remain ordinary releases
even when npm uses a prerelease version. Only successful registry verification
permits the final protected job to recheck the signed publication checkpoint and
create the GitHub release with generated notes. Signing, npm publication, and
GitHub finalization may each require environment approval. Temporary signing
keyrings and agents are isolated and removed before package building begins.

## One-time repository setup

These settings and credentials must be provisioned by maintainers; adding the
workflow files does not change them:

- Create the `release` environment, disable administrator bypass, and allow only
  the `main` branch through a single custom deployment branch policy. Required
  reviewers may follow the team's approval policy. The code checks bypass and
  branch policy but does not enforce reviewer identity or self-review settings.
- Set repository Actions variables `GPG_PUBLIC_KEY` (armored public certificate),
  `GPG_PRIMARY_FINGERPRINT`, and `GPG_SIGNING_FINGERPRINT` (uppercase 40-character
  fingerprints). Use a dedicated JavaScript release identity with an offline
  certification primary and exactly one protected signing subkey. Register its
  public certificate with the publisher GitHub account for verified signatures.
- Set environment secrets `GPG_PRIVATE_KEY` (protected signing-subkey-only export;
  no primary secret) and `GPG_PASSPHRASE`. Public-certificate fingerprints must
  exactly match the configured primary and signing fingerprints. Validation fails
  closed if public trust or environment policy is missing or unreadable.
- Set `PUBLISHER_GITHUB_TOKEN` in the `release` environment to a credential for
  `scylladb-publisher` with repository contents write and the read access needed
  to validate the release environment. Grant that account Write access to this
  repository as well; token permissions do not grant repository membership.
  Only the atomic push and GitHub release
  creation steps receive it; each verifies the authenticated account before
  publication. GPG signing identity alone does not authenticate a GitHub push.
- Allow only `scylladb-publisher` to bypass the pull request and required check
  rules for `main`, so CI/CD can push the two verified signed release commits.
  Keep these requirements for every other actor. Keep force pushes and branch
  deletion prohibited in a separate rule without a publisher bypass. Allow new
  immutable `v*` tags while preserving tag update and deletion protections.
  The built-in workflow token remains read-only in every job; only the dedicated
  npm publication job gets OIDC access. Never allow force pushes or tag
  replacement for recovery.
- Configure npm trusted publishing for `scylladb/alternator-client-javascript`,
  workflow `release.yml`, **environment `release`**, and direct `npm publish`.
  If bootstrapping requires a short-lived granular npm token, store `NPM_TOKEN`
  in the release environment; revoke and delete it after trusted publishing works.
  An existing trusted publisher with no environment restriction must be updated.

Public signing trust is kept in repository variables so a dedicated JavaScript
certificate can be provisioned independently. Review changes to those variables
with the same care as release secrets; changes affect accepted signing identity.
No real release or credentials are needed to run local tooling tests.

## Recovery

Use **Re-run failed jobs** (or **Re-run all jobs**) on the original Actions run.
Before refs are published, preparation restarts only if remote `main` still matches
the dispatch and the version tag is absent. After the atomic push, the run restores
its original version from signed `Release-Run` checkpoints, verifies signatures,
original baseline, and exact remote tag object, and skips signing and pushing.
Recovery fails if the development checkpoint was removed from remote `main`.
Later main commits and later releases do not prevent recovery.

The exact signed tag is repacked. An npm version with matching integrity skips
publication and preserves existing dist-tags; conflicting integrity fails visibly.
A matching GitHub release preserves its notes and assets; conflicting metadata
fails. Never delete or move tags, force-push main, or reuse an npm version. A new
dispatch cannot resume another run. Runs started before this workflow landed keep
their old workflow and require separate manual investigation.

The dry run does not exercise publisher authentication or protected-ref writes.
A successful preview alone cannot establish that those permissions are correct.
If the atomic push fails, inspect its sanitized error output and the matching
push in GitHub's repository rule insights for the rejected rules and actor.

Sanitized stage logs upload on failure. Raw private key/passphrase and token
representations are redacted before output or disk writes. Logs are bounded in
memory; overflow or cancellation fails instead of writing incomplete raw output.
Run summaries identify the baseline and prepared development commit.

## Tests

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/release -p 'test_*.py'
npm ci --ignore-scripts --prefix .github
node --test .github/tests/*.test.cjs
npm ci
npm run verify
make test-all
```

Tooling tests use disposable GnuPG keys and local Git history, never production
keys or publication. Integration tests need CCM and a ScyllaDB instance. After
merge and setup, run the credential-free Actions preview before the first approved
release; local tests cannot prove live environment approval or registry permission.
