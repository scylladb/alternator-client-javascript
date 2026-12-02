"""Offline release tests. Never contact GitHub, npm, or production signing keys."""
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import capture
import pipeline
import signing


class PipelineTests(unittest.TestCase):
    def test_versions_and_next_patch(self):
        for value in ('v1.0.1', 'v20.3.4', 'v2.0.0-rc.1'):
            with patch.dict(os.environ, RELEASE_VERSION=value):
                self.assertEqual(pipeline.version(), value)
        for value in ('1.0.1', 'v01.2.3', 'v1.2.3;echo bad', 'v1.2.3-01', 'v1.2.3\n'):
            with patch.dict(os.environ, RELEASE_VERSION=value):
                with self.assertRaises(signing.SigningError):
                    pipeline.version()
        with patch.object(signing, 'run', return_value='v1.9.9\nv1.10.0\nv1.11.0-rc.1\nv2.0.0\nother/v9.9.9\n'):
            self.assertEqual(pipeline.next_version(), 'v2.0.1')
        with patch.object(signing, 'run', return_value='v1.0.0-rc.1'):
            with self.assertRaises(signing.SigningError):
                pipeline.next_version()

    def test_local_release_rejected(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(signing.SigningError):
                pipeline.prepare()
            with self.assertRaises(signing.SigningError):
                pipeline.push()

    def test_publication_requires_publisher_account(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(signing, 'run') as run:
            with self.assertRaisesRegex(signing.SigningError, 'PUBLISHER_GITHUB_TOKEN'):
                pipeline.require_publisher()
            run.assert_not_called()
        with patch.dict(os.environ, GH_TOKEN='fixture-token'):
            for identity in ({'login': 'github-actions[bot]', 'id': 41898282},
                             {'login': 'scylladb-publisher', 'id': 123},
                             {'login': 'another-account', 'id': 338827103}):
                with patch.object(signing, 'run', return_value=json.dumps(identity)):
                    with self.assertRaisesRegex(signing.SigningError, 'scylladb-publisher'):
                        pipeline.require_publisher()
            with patch.object(signing, 'run', return_value=json.dumps({
                    'login': 'scylladb-publisher', 'id': 338827103})) as run:
                pipeline.require_publisher()
                run.assert_called_once_with(['gh', 'api', 'user'])

    def test_wrong_publisher_cannot_push_or_create_release(self):
        with patch.dict(os.environ, GH_TOKEN='fixture-token'), \
                patch.object(pipeline, 'require_release_context'), \
                patch.object(signing, 'run', return_value=json.dumps({
                    'login': 'github-actions[bot]', 'id': 41898282})) as run, \
                patch.object(signing, 'invoke') as invoke, \
                patch.object(signing, 'verify_release') as verify:
            for operation in (pipeline.push, pipeline.publish_release):
                with self.assertRaisesRegex(signing.SigningError, 'scylladb-publisher'):
                    operation()
            self.assertEqual(run.call_args_list, [unittest.mock.call(['gh', 'api', 'user'])] * 2)
            invoke.assert_not_called()
            verify.assert_not_called()

    def test_atomic_push_preserves_rejection_without_credentials(self):
        token = 'fixture-secret-token'
        credential = base64.b64encode(('x-access-token:' + token).encode()).decode()
        rejection = ('remote: Changes must be made through a pull request.\n'
                     'remote: 2 of 2 required status checks are expected.\n')
        result = subprocess.CompletedProcess([], 1, token + '\n', rejection + credential)
        with patch.dict(os.environ, GH_TOKEN=token, RELEASE_VERSION='v1.2.3'), \
                patch.object(pipeline, 'require_release_context'), \
                patch.object(pipeline, 'require_publisher'), \
                patch.object(pipeline, 'check_publication'), \
                patch.object(signing, 'verify_release'), \
                patch.object(signing, 'invoke', return_value=result) as invoke:
            with self.assertRaises(signing.SigningError) as raised:
                pipeline.push()
            message = str(raised.exception)
            self.assertIn(rejection, message)
            self.assertNotIn(token, message)
            self.assertNotIn(credential, message)
            command = invoke.call_args.args[0]
            self.assertEqual(command, ['git', 'push', '--atomic', 'origin',
                                      'HEAD:refs/heads/main', 'refs/tags/v1.2.3'])
            self.assertNotIn(token, ' '.join(command))
            env = invoke.call_args.kwargs['env']
            header_index = int(env['GIT_CONFIG_COUNT']) - 1
            self.assertEqual(env[f'GIT_CONFIG_VALUE_{header_index}'],
                             'AUTHORIZATION: basic ' + credential)
            invoke.return_value = subprocess.CompletedProcess([], 0, '', '')
            pipeline.push()

    def test_metadata_only_changes_versions(self):
        with tempfile.TemporaryDirectory() as tmp:
            previous = os.getcwd()
            try:
                os.chdir(tmp)
                Path('package.json').write_text(json.dumps({'name': '@scylladb/alternator-client', 'version': '1.0.0', 'scripts': {'build': 'keep'}}))
                Path('package-lock.json').write_text(json.dumps({'name': '@scylladb/alternator-client', 'version': '1.0.0', 'packages': {'': {'version': '1.0.0'}, 'node_modules/dep': {'version': '9.0.0'}}}))
                pipeline.update_manifests('v2.3.4-rc.1')
                self.assertEqual(json.loads(Path('package.json').read_text())['version'], '2.3.4-rc.1')
                lock = json.loads(Path('package-lock.json').read_text())
                self.assertEqual(lock['packages']['']['version'], '2.3.4-rc.1')
                self.assertEqual(lock['packages']['node_modules/dep']['version'], '9.0.0')
                self.assertEqual(json.loads(Path('package.json').read_text())['scripts'], {'build': 'keep'})
            finally:
                os.chdir(previous)

    def test_environment_policy_fails_closed(self):
        good = {'can_admins_bypass': False, 'deployment_branch_policy': {'protected_branches': False, 'custom_branch_policies': True}}
        policies = {'total_count': 1, 'branch_policies': [{'name': 'main', 'type': 'branch'}]}
        pipeline.check_environment(good, policies)
        with self.assertRaises(signing.SigningError):
            pipeline.check_environment({**good, 'can_admins_bypass': True}, policies)
        with self.assertRaises(signing.SigningError):
            pipeline.check_environment(good, {'total_count': 2, 'branch_policies': []})

    def test_remote_collision_and_moved_main(self):
        env = {'RELEASE_BASE_COMMIT': 'a' * 40, 'RELEASE_VERSION': 'v1.2.3'}
        with patch.dict(os.environ, env), patch.object(signing, 'release_baseline', return_value='a' * 40):
            with patch.object(signing, 'run', return_value='b' * 40 + '\trefs/heads/main\n'):
                with self.assertRaises(signing.SigningError):
                    pipeline.check_unpublished_refs('v1.2.3')
            with patch.object(signing, 'run', side_effect=['a' * 40 + '\trefs/heads/main\n', 'c' * 40 + '\trefs/tags/v1.2.3\n']):
                with self.assertRaises(signing.SigningError):
                    pipeline.check_unpublished_refs('v1.2.3')

    def test_npm_token_redacted_in_all_forms(self):
        token = 'npm_very-secret-release-token'
        forms = capture.secret_forms({'NODE_AUTH_TOKEN': token})
        self.assertIn(token.encode(), forms)
        self.assertIn(base64.b64encode(token.encode()), forms)


class SignedHistoryTests(unittest.TestCase):
    """Exercise real GnuPG subkey import, signed Git history, and public-only checks."""
    def test_signed_history_and_tampered_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            keyring = root / 'keyring'
            keyring.mkdir(mode=0o700)
            env = {**os.environ, 'GNUPGHOME': str(keyring)}
            def gpg(*args):
                return subprocess.check_output(['gpg', '--batch', '--pinentry-mode', 'loopback', '--passphrase', 'fixture-passphrase', *args], env=env, stderr=subprocess.DEVNULL, text=True)
            gpg('--quick-generate-key', 'Fixture <fixture@example.invalid>', 'ed25519', 'cert', '1d')
            primary = [row.split(':')[9] for row in gpg('--with-colons', '--list-keys').splitlines() if row.startswith('fpr:')][0]
            gpg('--quick-add-key', primary, 'ed25519', 'sign', '1d')
            fingerprints = [row.split(':')[9] for row in gpg('--with-colons', '--list-keys').splitlines() if row.startswith('fpr:')]
            public = gpg('--armor', '--export', primary)
            private = gpg('--armor', '--export-secret-subkeys', primary)
            previous = os.getcwd()
            try:
                os.chdir(root)
                subprocess.run(['git', 'init', '-q'], check=True)
                Path('.git/info/exclude').write_text('/keyring/\n/remote.git/\n')
                Path('package.json').write_text(json.dumps({'name': '@scylladb/alternator-client', 'version': '1.0.0'}))
                Path('package-lock.json').write_text(json.dumps({'name': '@scylladb/alternator-client', 'version': '1.0.0', 'packages': {'': {'version': '1.0.0'}}}))
                signing.run(['git', 'add', 'package.json', 'package-lock.json'])
                subprocess.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Baseline'], check=True)
                baseline = signing.run(['git', 'rev-parse', 'HEAD']).strip()
                config = {'GPG_PUBLIC_KEY': public, 'GPG_PRIMARY_FINGERPRINT': primary, 'GPG_SIGNING_FINGERPRINT': fingerprints[1], 'RELEASE_GPG_PRIVATE_KEY': private, 'RELEASE_GPG_PASSPHRASE': 'fixture-passphrase', 'RELEASE_BASE_COMMIT': baseline, 'GITHUB_SHA': baseline, 'RELEASE_VERSION': 'v1.2.3', 'GITHUB_ACTIONS': 'true', 'GITHUB_REF': 'refs/heads/main', 'GITHUB_WORKFLOW_REF': pipeline.REPOSITORY + '/.github/workflows/release.yml@refs/heads/main', 'GITHUB_RUN_ID': '123', 'GITHUB_REPOSITORY': pipeline.REPOSITORY, 'GITHUB_STEP_SUMMARY': str(root / '.git' / 'summary')}
                with patch.dict(os.environ, config), patch.object(signing, 'PRIMARY', primary), patch.object(signing, 'SIGNING', fingerprints[1]):
                    remote = root / 'remote.git'
                    signing.run(['git', 'init', '--bare', str(remote)])
                    signing.run(['git', 'remote', 'add', 'origin', str(remote)])
                    signing.run(['git', 'push', 'origin', 'HEAD:refs/heads/main'])
                    refs = signing.run(['git', 'for-each-ref'])
                    remote_refs = signing.run(['git', 'ls-remote', 'origin'])
                    with patch.dict(os.environ, {k: v for k, v in os.environ.items() if not k.startswith('RELEASE_GPG_')}, clear=True):
                        pipeline.preview()
                    self.assertEqual(signing.run(['git', 'rev-parse', 'HEAD']).strip(), baseline)
                    self.assertEqual(signing.run(['git', 'for-each-ref']), refs)
                    self.assertEqual(signing.run(['git', 'ls-remote', 'origin']), remote_refs)
                    self.assertEqual(json.loads(Path('package.json').read_text())['version'], '1.2.3')
                    signing.run(['git', 'checkout', '--', 'package.json', 'package-lock.json'])
                    pipeline.prepare()
                    self.assertEqual(json.loads(Path('package.json').read_text())['version'], '1.2.4-dev.0')
                    tagged = json.loads(signing.run(['git', 'show', 'v1.2.3:package.json']))
                    self.assertEqual(tagged['version'], '1.2.3')
                    checkpoint = signing.run(['git', 'rev-parse', 'HEAD']).strip()
                    self.assertEqual(pipeline.published_run(), (checkpoint, 'v1.2.3'))
                    signing.run(['git', 'push', '--atomic', 'origin', 'HEAD:refs/heads/main', 'refs/tags/v1.2.3'])
                    with patch.dict(os.environ, RELEASE_RESUME_COMMIT=checkpoint), patch.object(pipeline, 'existing_release', return_value=None):
                        pipeline.verify_resume()
                    # Verify with no private inputs in the parent environment.
                    with patch.dict(os.environ, {k: v for k, v in os.environ.items() if not k.startswith('RELEASE_GPG_')}, clear=True):
                        signing.verify_release('v1.2.3')
                        signing.run(['git', 'tag', '-d', 'v1.2.3'])
                        signing.run(['git', 'tag', 'v1.2.3', 'HEAD~1'])
                        with self.assertRaises(signing.SigningError):
                            signing.verify_release('v1.2.3')
            finally:
                os.chdir(previous)
                subprocess.run(['gpgconf', '--homedir', str(keyring), '--kill', 'gpg-agent'], check=False)


if __name__ == '__main__':
    unittest.main()
