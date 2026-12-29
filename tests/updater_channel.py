#!/usr/bin/env python3
"""Updater boundary tests using temporary files and SQLite. No host operations."""
from contextlib import closing, redirect_stderr
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1] / 'deploy'
sys.path.insert(0, str(DEPLOY))
import package_manager
import updater


class Response(io.BytesIO):
    def __init__(self, content, length):
        super().__init__(content)
        self.headers = {'Content-Length': str(length)}

    def geturl(self):
        return 'https://github.com/ItzGlace/CGPanel/releases'


class Tests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = root = Path(directory.name)
        self.enterContext(patch.multiple(updater, ROOT=root, CONFIG=root, PAYLOAD=root / 'payload',
                                        DATABASE=root / 'panel.db'))
        self.enterContext(redirect_stderr(io.StringIO()))
        self.enterContext(patch.object(updater.time, 'sleep'))
        self.network = self.enterContext(patch.object(updater.urllib.request, 'urlopen',
                                                       side_effect=AssertionError('Unexpected network request')))
        self.marker = root / 'package-channel'
        self.marker.write_text('apt\n')
        self.preference = root / 'updates.json'
        self.preference.write_text('{"enabled":true}')
        self.version = root / 'version'
        self.version.write_text('0.7.2\n')
        self.path = root / 'status.json'
        with closing(sqlite3.connect(updater.DATABASE)) as db, db:
            db.execute('CREATE TABLE jobs (status TEXT)')
        self.target = '0.8.0'
        self.index = True
        self.commands = []
        self.install = lambda: self.version.write_text(self.target)
        self.download = lambda: None
        self.failure = None
        self.enterContext(patch.object(subprocess, 'run', side_effect=self.query))
        self.enterContext(patch.object(package_manager, 'locked_paths', return_value=[]))
        real_commands = package_manager.apt_commands

        def commands(arguments, **kwargs):
            return real_commands(arguments, runner=self.apt, **kwargs)

        self.enterContext(patch.object(package_manager, 'apt_commands', commands))
        original_run_path = updater.runpy.run_path

        def load(path):
            adapter = original_run_path(path)
            adapter['update'].__globals__['check_space'] = lambda package: None
            return adapter

        self.enterContext(patch.object(updater.runpy, 'run_path', load))

    def query(self, args, **kwargs):
        self.assertEqual(kwargs['env']['LC_ALL'], 'C')
        if args[0] == 'dpkg-query':
            output = 'install ok installed ' + self.version.read_text().strip()
        elif args[1] == 'policy':
            output = 'cgpanel:\n  Candidate: ' + self.target
        elif args[1] == 'madison':
            output = f' cgpanel | {self.target} | https://example.test/apt ./ Packages\n' if self.index else ''
        else:
            self.fail(args)
        return subprocess.CompletedProcess(args, 0, output)

    def apt(self, args, **kwargs):
        self.assertEqual(kwargs['env']['LC_ALL'], 'C')
        self.assertIn('APT::Get::AllowUnauthenticated=false', args)
        self.assertIn('Acquire::AllowInsecureRepositories=false', args)
        self.commands.append(args)
        if self.failure:
            return subprocess.CompletedProcess(args, 100, self.failure)
        if 'install' in args:
            self.assertIn('cgpanel=' + self.target, args)
            self.assertIn('--only-upgrade', args)
            if '--download-only' in args:
                self.download()
            else:
                self.assertIn('--no-download', args)
                self.assertIsNone(kwargs['timeout'])
                self.install()
        return subprocess.CompletedProcess(args, 0, 'OK')

    def invoke(self, mode='--apply', expected=0):
        code = updater.Update(mode).execute()
        status = json.loads(self.path.read_text())
        self.assertEqual(code, expected, status)
        return status

    def test_disabled_timer_does_not_erase_status_and_manual_check_does_not_install(self):
        self.preference.write_text('{"enabled":false}')
        self.path.write_text('{"state":"current","checked_at":4}')
        self.assertEqual(self.invoke('--auto')['checked_at'], 4)
        self.assertFalse(self.commands)
        result = self.invoke('--check')
        self.assertEqual(result['state'], 'available')
        self.assertEqual(result['channel'], 'apt')
        self.assertEqual(result['installed'], '0.7.2')
        self.assertEqual(result['available'], 'v0.8.0')
        self.assertTrue(result['release_url'].endswith('/releases/tag/v0.8.0'))
        self.assertEqual(len(self.commands), 1)
        self.network.assert_not_called()
        self.assertEqual(self.invoke()['installed'], self.target)

    def test_failed_refresh_preserves_last_success_and_never_uses_github(self):
        self.path.write_text('{"checked_at":7}')
        self.failure = 'The repository is not signed: https://foo:bar@example.test?token=hidden'
        result = self.invoke(expected=1)
        self.assertEqual(result['state'], 'failed')
        self.assertEqual(result['checked_at'], 7)
        self.assertIn('not signed', result['error'])
        self.assertNotIn('bar', result['error'])
        self.assertNotIn('hidden', (self.root / 'last-update.log').read_text())
        self.assertEqual(len(self.commands), 1)
        self.network.assert_not_called()

    def test_half_configured_install_does_not_report_success(self):
        self.install = lambda: None
        result = self.invoke(expected=1)
        self.assertEqual(result['state'], 'failed')
        self.assertIn('dpkg --audit', result['error'])
        self.assertEqual(len(self.commands), 3)

    def test_missing_source_is_not_treated_as_current(self):
        self.index = False
        self.target = '0.7.2'
        self.assertIn('package index', self.invoke('--check', 1)['error'])

    def test_no_downgrade(self):
        self.target = '0.7.1'
        self.assertEqual(self.invoke()['state'], 'current')
        self.assertEqual(len(self.commands), 1)

    def test_malformed_channel_and_missing_package_marker_do_not_fall_back(self):
        self.marker.write_text('unknown')
        self.assertIn('Unknown package channel', self.invoke(expected=1)['error'])
        self.marker.unlink()
        updater.PAYLOAD.touch()
        self.assertIn('Missing', self.invoke(expected=1)['error'])
        self.network.assert_not_called()

    def test_busy_jobs_defer_automatic_install(self):
        with closing(sqlite3.connect(updater.DATABASE)) as db, db:
            db.execute("INSERT INTO jobs VALUES('running')")
        result = self.invoke('--auto', updater.TEMPFAIL)
        self.assertEqual(result['state'], 'deferred')
        self.assertEqual(len(self.commands), 1)

    def test_disabled_during_download_aborts_before_activation(self):
        self.download = lambda: self.preference.write_text('{"enabled":false}')
        self.assertEqual(self.invoke('--auto')['state'], 'available')
        self.assertEqual(len(self.commands), 2)
        self.assertEqual(self.version.read_text().strip(), '0.7.2')

    def test_installer_failure_details_survive_wrapper(self):
        def rollback():
            self.path.write_text('{"state":"failed","stage":"Previous installation restored","available":"v0.8.0"}')
            raise RuntimeError('package script failed')
        self.install = rollback
        self.assertEqual(self.invoke('--auto', 1)['stage'], 'Previous installation restored')
        self.assertEqual(len(self.commands), 3)

    def test_github_check_includes_bounded_notes_and_rejects_prereleases(self):
        self.marker.unlink()
        release = {'tag_name': 'v0.8.0', 'body': 'notes' * 3000}
        with patch.object(updater, 'fetch', return_value=json.dumps(release)):
            result = self.invoke('--check')
        self.assertEqual(result['channel'], 'github')
        self.assertEqual(len(result['release_notes']), 6000)
        with patch.object(updater, 'fetch', return_value=json.dumps(dict(release, prerelease=True))):
            self.assertEqual(self.invoke('--auto', 1)['state'], 'failed')
        self.assertFalse(self.commands)

    def test_truncated_download_retries_from_zero_and_hashes_new_file(self):
        self.network.side_effect = [Response(b'X', 4), Response(b'good', 4)]
        bundle = self.root / 'bundle'
        digest = updater.fetch(updater.RELEASES, 10, destination=bundle, task=updater.Update('--apply'), size=4)
        self.assertEqual(digest, updater.hashlib.sha256(b'good').hexdigest())
        self.assertEqual(bundle.read_bytes(), b'good')
        self.assertEqual(self.network.call_count, 2)

    def test_automatic_network_retries_are_bounded(self):
        self.marker.unlink()
        self.network.side_effect = TimeoutError('interrupted')
        self.assertEqual(self.invoke('--auto', updater.TEMPFAIL)['state'], 'failed')
        self.assertEqual(self.network.call_count, 3)

    def test_checksum_mismatch_removes_staging_and_does_not_install(self):
        self.marker.unlink()
        asset = 'CGPanel-v0.8.0-linux-x86_64.tar.gz'
        release = json.dumps({'tag_name': 'v0.8.0', 'assets': [
            {'name': asset, 'size': 4}, {'name': 'SHA256SUMS'},
        ]}).encode()
        sums = ('a' * 64 + '  ' + asset + '\n').encode()
        self.network.side_effect = [Response(release, len(release)), Response(sums, len(sums)), Response(b'oops', 4)]
        with patch.object(updater.platform, 'machine', return_value='x86_64'), patch.object(updater, 'require_space'):
            self.assertIn('checksum verification failed', self.invoke(expected=1)['error'])
        self.assertFalse(list(self.root.glob('release-*')))

    def test_low_space_is_actionable(self):
        with patch.object(updater.shutil, 'disk_usage') as usage:
            usage.return_value.free = 100
            with self.assertRaisesRegex(RuntimeError, 'Free space before retrying'):
                updater.require_space(self.root, 4)


if __name__ == '__main__':
    unittest.main()
