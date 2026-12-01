"""Publication-side artifact verification without lifecycle execution."""
import base64
import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

import artifact
import signing


class ArtifactTests(unittest.TestCase):
    def fixture(self, directory, *, name='@scylladb/alternator-client', version='1.2.3', duplicate=False):
        path = Path(directory) / 'release.tgz'
        data = json.dumps({'name': name, 'version': version, 'scripts': {'prepublishOnly': 'exit 99'}}).encode()
        with tarfile.open(path, 'w:gz') as archive:
            for _ in range(2 if duplicate else 1):
                member = tarfile.TarInfo('package/package.json')
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
        digest = 'sha512-' + base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
        return path, digest

    def test_accepts_exact_bytes_without_running_manifest_script(self):
        with tempfile.TemporaryDirectory() as directory:
            path, digest = self.fixture(directory)
            self.assertEqual(artifact.verify(directory, digest, 'v1.2.3', 'latest'), path)

    def test_rejects_modified_download_wrong_identity_and_duplicate_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            path, digest = self.fixture(directory)
            path.write_bytes(path.read_bytes() + b'tampered')
            with self.assertRaises(signing.SigningError):
                artifact.verify(directory, digest, 'v1.2.3', 'latest')
            for options in ({'name': 'other'}, {'version': '9.9.9'}, {'duplicate': True}):
                _, digest = self.fixture(directory, **options)
                with self.assertRaises(signing.SigningError):
                    artifact.verify(directory, digest, 'v1.2.3', 'latest')

    def test_rejects_extra_files_symlinks_and_wrong_dist_tag(self):
        with tempfile.TemporaryDirectory() as directory:
            path, digest = self.fixture(directory)
            for tag in ('next', 'latest\n'):
                with self.assertRaises(signing.SigningError):
                    artifact.verify(directory, digest, 'v1.2.3', tag)
            extra = Path(directory) / 'unexpected'
            extra.write_text('extra')
            with self.assertRaises(signing.SigningError):
                artifact.verify(directory, digest, 'v1.2.3', 'latest')
            extra.unlink()
            target = path.with_suffix('.original')
            path.rename(target)
            path.symlink_to(target)
            with self.assertRaises(signing.SigningError):
                artifact.verify(directory, digest, 'v1.2.3', 'latest')
