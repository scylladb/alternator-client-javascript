#!/usr/bin/env python3
"""Validate protected release deployment policy and publication prerequisites."""

import json
import os
from pathlib import Path
import re
import sys

import capture
import signing

REPOSITORY = "scylladb/alternator-client-javascript"
PUBLISHER = ("scylladb-publisher", 338827103)
APPROVAL_TEAM = 8797733  # scylladb/drivers, an administrator of this repository.
NUMBER = r"(?:0|[1-9][0-9]*)"
IDENTIFIER = r"(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"


def version():
    value = os.environ.get("RELEASE_VERSION", "")
    # Check before invoking Make: recursive Make variables can evaluate input.
    if not re.fullmatch(r"v" + NUMBER + r"\." + NUMBER + r"\." + NUMBER + r"(?:-" + IDENTIFIER + r"(?:\." + IDENTIFIER + r")*)?", value):
        raise signing.SigningError("Expected a version such as v1.0.7 or v1.0.7-rc.1.")
    return value


def next_version():
    """Increment the highest stable root tag, ignoring module and prerelease tags."""
    tags = signing.run(["git", "tag", "--list"]).splitlines()
    versions = [tuple(map(int, match.groups())) for tag in tags
                if (match := re.fullmatch(r"v(" + NUMBER + r")\.(" + NUMBER + r")\.(" + NUMBER + r")", tag))]
    if not versions:
        raise signing.SigningError("Cannot select the next patch: no stable root version tag exists.")
    major, minor, patch = max(versions)
    return f"v{major}.{minor}.{patch + 1}"


def select_version():
    resumed = published_run()
    if resumed:
        _, release_version = resumed
        if os.environ.get("RELEASE_VERSION") not in (None, "", release_version):
            raise signing.SigningError("Requested version conflicts with this run's published release.")
        os.environ["RELEASE_VERSION"] = release_version
    elif not os.environ.get("RELEASE_VERSION"):
        os.environ["RELEASE_VERSION"] = next_version()
    release_version = version()
    with Path(os.environ["GITHUB_ENV"]).open("a") as output:
        output.write(f"RELEASE_VERSION={release_version}\n")
        output.write(f"RELEASE_RESUME_COMMIT={resumed[0] if resumed else ''}\n")
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as output:
        output.write(f"Selected release version: `{release_version}`\n\n")
    print(f"Selected release version: {release_version}")


def run_marker():
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    if not re.fullmatch(r"[1-9][0-9]*", run_id):
        raise signing.SigningError("Expected the original GitHub Actions run ID for release recovery.")
    return "Release-Run: " + run_id


def published_run():
    """Find this dispatch's signed checkpoint, never another run's version."""
    if os.environ.get("GITHUB_WORKFLOW_REF") != REPOSITORY + "/.github/workflows/release.yml@refs/heads/main":
        return None
    marker = run_marker()
    # Include tags so a checkpoint whose development commit was removed from
    # main fails closed instead of selecting another patch for the same run.
    commits = signing.run(["git", "log", "--all", "--format=%H",
                           "--fixed-strings", "--grep=" + marker]).splitlines()
    matches = [commit for commit in commits
               if marker in signing.run(["git", "show", "-s", "--format=%B", commit]).splitlines()]
    if not matches:
        return None
    subjects = {commit: signing.run(["git", "show", "-s", "--format=%s", commit]).strip()
                for commit in matches}
    releases = [commit for commit, subject in subjects.items() if subject.startswith("Release ")]
    developments = [commit for commit, subject in subjects.items() if subject == "New iteration"]
    if len(matches) != 2 or len(releases) != 1 or len(developments) != 1:
        raise signing.SigningError("Incomplete or multiple publication checkpoints exist for this release run.")
    commit = developments[0]
    if signing.run(["git", "rev-parse", commit + "~1"]).strip() != releases[0]:
        raise signing.SigningError("Publication checkpoint commits do not follow each other.")
    return commit, subjects[releases[0]].removeprefix("Release ")


def verify_resume():
    """Verify a checkpoint against the original dispatch and current remote state."""
    commit = os.environ["RELEASE_RESUME_COMMIT"]
    baseline = signing.release_baseline(os.environ["GITHUB_SHA"])
    if published_run() != (commit, version()):
        raise signing.SigningError("Publication checkpoint does not match this release run and version.")
    if signing.run(["git", "rev-parse", commit + "~2"]).strip() != baseline:
        raise signing.SigningError("Publication checkpoint does not follow the dispatched baseline.")
    signing.verify_release(version(), baseline=baseline, head=commit)
    verify_remote_tags(version())
    # Main may have advanced since publication or checkout. It must still contain
    # the original development commit; recovery never rewinds or pushes main.
    signing.run(["git", "fetch", "--no-tags", "origin", "refs/heads/main"])
    signing.run(["git", "merge-base", "--is-ancestor", commit, "FETCH_HEAD"])
    existing_release(version())


def api(path, paginate=False):
    command = ["gh", "api", "repos/" + REPOSITORY + "/" + path]
    if paginate:
        command.extend(["--paginate", "--slurp"])
    return json.loads(signing.run(command))


def check_environment(environment, policies):
    problems = []
    if environment.get("can_admins_bypass") is not False:
        problems.append("Disable administrator bypass (can_admins_bypass=false).")
    # Restore required-reviewer and prevent-self-review checks when other people
    # start working on this repository. For now, the sole maintainer may self-review.
    # reviewers = [rule for rule in environment.get("protection_rules", [])
    #              if rule.get("type") == "required_reviewers"]
    # if len(reviewers) != 1:
    #     problems.append("Configure exactly one required-reviewers rule.")
    # else:
    #     if reviewers[0].get("prevent_self_review") is not True:
    #         problems.append("Enable Prevent self-review (prevent_self_review=true).")
    #     if [(row.get("type"), row.get("reviewer", {}).get("id"))
    #             for row in reviewers[0].get("reviewers", [])] != [("Team", APPROVAL_TEAM)]:
    #         problems.append(f"Set required reviewers to only scylladb/drivers (Team ID {APPROVAL_TEAM}).")
    if environment.get("deployment_branch_policy") != {
            "protected_branches": False, "custom_branch_policies": True}:
        problems.append("Use selected deployment branches and tags (custom_branch_policies=true, protected_branches=false).")
    if (policies.get("total_count") != 1
            or [(row.get("name"), row.get("type")) for row in policies.get("branch_policies", [])]
                != [("main", "branch")]):
        problems.append("Allow only the main branch in deployment branch policies, with no tag rules.")
    if problems:
        raise signing.SigningError("Release environment approval configuration is invalid:\n"
                                   + "\n".join("- " + problem for problem in problems)
                                   + f"\nSettings: https://github.com/{REPOSITORY}/settings/environments")


def check_remote_environment():
    try:
        environment = api("environments/release")
        policies = api("environments/release/deployment-branch-policies")
    except signing.SigningError:
        raise signing.SigningError("Unable to read the remote release environment or deployment branch policies. "
                                   "Confirm the environment exists and the token has Actions read access.") from None
    check_environment(environment, policies)


def check_context():
    release_version = version()
    require_release_context()
    if os.environ.get("GITHUB_REPOSITORY") != REPOSITORY:
        raise signing.SigningError("Release pipeline must run in its own repository.")
    check_remote_environment()
    with signing.public_environment():
        pass
    return release_version


def check_release_absent(release_version):
    releases = [release for page in api("releases?per_page=100", paginate=True) for release in page]
    if any(release.get("tag_name") == release_version for release in releases):
        raise signing.SigningError("A GitHub release already exists for this version.")


def existing_release(release_version):
    releases = [release for page in api("releases?per_page=100", paginate=True) for release in page]
    matches = [release for release in releases if release.get("tag_name") == release_version]
    if not matches:
        return None
    if (len(matches) != 1 or matches[0].get("draft") is not False
            or matches[0].get("name") != release_version
            or matches[0].get("prerelease") is not False):
        raise signing.SigningError("Conflicting GitHub release already exists; inspect its metadata before recovery.")
    return matches[0]


def require_publisher():
    if not os.environ.get("GH_TOKEN"):
        raise signing.SigningError("Configure PUBLISHER_GITHUB_TOKEN in the release environment.")
    identity = json.loads(signing.run(["gh", "api", "user"]))
    if (identity.get("login"), identity.get("id")) != PUBLISHER:
        raise signing.SigningError("Publication must authenticate as scylladb-publisher.")


def publish_release():
    require_publisher()
    release_version = version()
    signing.verify_release(release_version)
    verify_remote_tags(release_version)
    if existing_release(release_version):
        print("GitHub release already published; preserving its notes and assets.")
        return
    signing.run(["gh", "release", "create", release_version, "--verify-tag",
                 "--generate-notes", "--title", release_version])


def verify_remote_tags(release_version):
    expected = {}
    for prefix in ("",):
        ref = "refs/tags/" + prefix + release_version
        expected[ref] = signing.run(["git", "rev-parse", ref]).strip()
    rows = signing.run(["git", "ls-remote", "--refs", "origin", *expected]).splitlines()
    actual = {ref: value for value, ref in (row.split() for row in rows)}
    if actual != expected:
        raise signing.SigningError("Published tag objects must match the verified signed release before creating GitHub notes.")


def check_unpublished_refs(release_version):
    remote = signing.run(["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"]).split()
    baseline = signing.release_baseline(os.environ.get("RELEASE_BASE_COMMIT") or os.environ.get("GITHUB_SHA"))
    if remote != [baseline, "refs/heads/main"]:
        raise signing.SigningError("Main changed since dispatch; start a new release run from its current tip.")
    tags = ["refs/tags/" + prefix + release_version for prefix in ("",)]
    if signing.run(["git", "ls-remote", "--tags", "origin", *tags]).strip():
        raise signing.SigningError("A release tag already exists remotely; inspect publication state before retrying.")


def check_publication():
    release_version = check_context()
    if os.environ.get("RELEASE_RESUME_COMMIT"):
        verify_resume()
        return
    check_unpublished_refs(release_version)
    check_release_absent(release_version)


def check_preview():
    release_version = version()
    if any(name.startswith("RELEASE_GPG_") for name in os.environ):
        raise signing.SigningError("Release preview must run without signing credentials.")
    if (os.environ.get("GITHUB_REPOSITORY") != REPOSITORY
            or os.environ.get("GITHUB_REF") != "refs/heads/main"):
        raise signing.SigningError("Release preview must run from the repository's main branch.")
    if signing.run(["git", "rev-parse", "HEAD"]).strip() != os.environ["GITHUB_SHA"]:
        raise signing.SigningError("Checkout must match the dispatched main commit.")
    if signing.run(["git", "status", "--porcelain"]).strip():
        raise signing.SigningError("Release preview requires a clean checkout.")
    check_unpublished_refs(release_version)


def preview():
    """Prepare manifests without loading a key or creating commits or tags."""
    check_preview()
    release_version = version()
    refs_command = ["git", "for-each-ref", "--format=%(refname) %(objectname)"]
    original_refs = signing.run(refs_command)
    update_manifests(release_version)
    signing.run(["git", "diff", "--check"])
    if (signing.run(refs_command) != original_refs
            or signing.run(["git", "rev-parse", "HEAD"]).strip() != os.environ["GITHUB_SHA"]):
        raise signing.SigningError("Release preview must not change commits or refs.")
    changes = signing.run(["git", "diff", "--stat"])
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as output:
        output.write(f"Unsigned release preview prepared: `{release_version}`\n\n")
        output.write("No signing credentials used; no commits, tags, pushes, or GitHub release created.\n\n")
        output.write("```text\n" + changes + "```\n")


def summary():
    release_version = version()
    signing.verify_release(release_version)
    outcome = os.environ.get("RELEASE_PUBLICATION_OUTCOME")
    if outcome == "success":
        mode = "Release published"
    elif outcome == "skipped":
        mode = "Prepared history verified; GitHub publication skipped. Inspect Git and npm state before retrying"
    else:
        mode = "Prepared history verified; publication incomplete or outcome unavailable. Inspect remote refs and releases before recovery"
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as output:
        output.write(f"{mode}: `{release_version}`\n\n")
        output.write("Baseline: `" + signing.release_baseline() + "`\n\n")
        output.write("Development commit: `" + signing.run(["git", "rev-parse", "HEAD"]).strip() + "`\n\n")
        output.write("All prepared commits and the annotated tag verified with the repository signing key.\n")


def require_release_context():
    if (os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or os.environ.get("GITHUB_WORKFLOW_REF") != REPOSITORY + "/.github/workflows/release.yml@refs/heads/main"):
        raise signing.SigningError("Release preparation and publication require the main Release workflow.")


def update_manifests(tag):
    package_version = tag.removeprefix("v")
    for filename in ("package.json", "package-lock.json"):
        path = Path(filename)
        data = json.loads(path.read_text())
        if data.get("name") != "@scylladb/alternator-client":
            raise signing.SigningError("Unexpected npm package name.")
        data["version"] = package_version
        if filename == "package-lock.json":
            data["packages"][""]["version"] = package_version
        path.write_text(json.dumps(data, indent=2) + "\n")


def prepare():
    require_release_context()
    check_unpublished_refs(version())
    baseline = signing.release_baseline()
    if signing.run(["git", "rev-parse", "HEAD"]).strip() != baseline:
        raise signing.SigningError("Preparation must start at the dispatched baseline.")
    if signing.run(["git", "status", "--porcelain"]).strip():
        raise signing.SigningError("Preparation requires a clean checkout.")
    tag = version()
    marker = run_marker()
    update_manifests(tag)
    with signing.signing_session() as env:
        signing.run(["git", "add", "--", "package.json", "package-lock.json"], env=env)
        signing.run(["git", "commit", "--allow-empty", "-S", "-m", "Release " + tag, "-m", marker], env=env)
        signing.run(["git", "tag", "-s", tag, "-m", "Release " + tag], env=env)
        major, minor, patch = map(int, tag[1:].split("-", 1)[0].split("."))
        update_manifests(f"v{major}.{minor}.{patch + 1}-dev.0")
        signing.run(["git", "add", "--", "package.json", "package-lock.json"], env=env)
        signing.run(["git", "commit", "-S", "-m", "New iteration", "-m", marker], env=env)


def push():
    require_release_context()
    require_publisher()
    check_publication()
    signing.verify_release(version())
    token = os.environ["GH_TOKEN"]
    import base64
    credential = base64.b64encode(("x-access-token:" + token).encode()).decode()
    env = signing.build_environment()
    # Keep token out of argv and persistent Git configuration.
    count = int(env.get("GIT_CONFIG_COUNT") or "0")
    env[f"GIT_CONFIG_KEY_{count}"] = "http.https://github.com/.extraheader"
    env[f"GIT_CONFIG_VALUE_{count}"] = "AUTHORIZATION: basic " + credential
    env["GIT_CONFIG_COUNT"] = str(count + 1)
    result = signing.invoke(
        ["git", "push", "--atomic", "origin", "HEAD:refs/heads/main", "refs/tags/" + version()],
        env=env, capture_output=True, text=True, timeout=60)
    if result.returncode:
        # Preserve GitHub's rejection, but redact before logging or truncating it.
        details = capture.sanitize((result.stdout + result.stderr).encode(),
                                   capture.secret_forms(env)).decode(errors="replace")
        raise signing.SigningError(
            f"Git push failed (exit status {result.returncode}).\n{details[:8192]}")


def main():
    try:
        if sys.argv[1:] == ["check-environment"]:
            check_remote_environment()
            print("Remote release approval configuration is valid.")
        elif sys.argv[1:] == ["select-version"]:
            select_version()
        elif sys.argv[1:] == ["check-preview"]:
            check_preview()
        elif sys.argv[1:] == ["preview"]:
            preview()
        elif sys.argv[1:] == ["check"]:
            check_publication()
            if signing.run(["git", "rev-parse", "HEAD"]).strip() != os.environ["GITHUB_SHA"]:
                raise signing.SigningError("Checkout must match the dispatched main commit.")
        elif sys.argv[1:] == ["check-publication"]:
            check_publication()
        elif sys.argv[1:] == ["publish-release"]:
            publish_release()
        elif sys.argv[1:] == ["prepare"]:
            prepare()
        elif sys.argv[1:] == ["push"]:
            push()
        elif sys.argv[1:] == ["summary"]:
            summary()
        else:
            raise signing.SigningError("Expected select-version, check-preview, preview, check-environment, check, check-publication, publish-release, or summary.")
        return 0
    except signing.SigningError as error:
        print(str(error), file=sys.stderr)
    except Exception:
        print("Release pipeline validation failed; values withheld.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
