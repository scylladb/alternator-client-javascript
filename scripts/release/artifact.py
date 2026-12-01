#!/usr/bin/env python3
"""Verify the exact smoke-tested npm tarball without extracting or executing it."""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys
import tarfile

import pipeline
import signing


def verify(directory, expected_integrity, version, dist_tag):
    if not re.fullmatch(r'sha512-[A-Za-z0-9+/]{86}==', expected_integrity):
        raise signing.SigningError('Expected a canonical SHA512 integrity value.')
    if dist_tag != ('next' if '-' in version else 'latest'):
        raise signing.SigningError('npm dist-tag does not match the release version.')
    files = list(Path(directory).iterdir())
    if (len(files) != 1 or not re.fullmatch(r'[A-Za-z0-9._-]+\.tgz', files[0].name)
            or files[0].is_symlink() or not files[0].is_file()):
        raise signing.SigningError('Expected exactly one regular npm tarball.')
    artifact = files[0]
    if artifact.stat().st_size > 64 * 1024 * 1024:
        raise signing.SigningError('Release tarball exceeds the size limit.')
    with artifact.open('rb') as stream:
        actual = 'sha512-' + base64.b64encode(hashlib.file_digest(stream, 'sha512').digest()).decode()
    if not hmac.compare_digest(actual, expected_integrity):
        raise signing.SigningError('Downloaded tarball differs from the smoke-tested artifact.')
    # Inspect only package metadata. No extraction, scripts, or dependency loading.
    with tarfile.open(artifact, 'r:gz') as archive:
        members = []
        for index, member in enumerate(archive):
            if index >= 10000:
                raise signing.SigningError('Release tarball has too many members.')
            if member.name == 'package/package.json':
                members.append(member)
        if len(members) != 1 or not members[0].isfile() or members[0].size > 65536:
            raise signing.SigningError('Expected one bounded regular package manifest.')
        with archive.extractfile(members[0]) as stream:
            metadata = json.load(stream)
    if metadata.get('name') != '@scylladb/alternator-client' or metadata.get('version') != version.removeprefix('v'):
        raise signing.SigningError('Tarball metadata does not match the requested release.')
    return artifact.resolve()


def main():
    try:
        artifact = verify(os.environ['ARTIFACT_DIR'], os.environ['EXPECTED_INTEGRITY'],
                          pipeline.version(), os.environ['DIST_TAG'])
        with Path(os.environ['GITHUB_OUTPUT']).open('a') as output:
            output.write(f'artifact={artifact}\n')
        print('Downloaded npm tarball matches the smoke-tested digest and release metadata.')
        return 0
    except Exception:
        print('Release artifact verification failed; publication blocked.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
