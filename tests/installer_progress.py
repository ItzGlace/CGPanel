#!/usr/bin/env python3
"""Exercise installer progress in isolation without accessing host services."""
import ast
import json
import os
import pathlib
import tempfile
import time
import unittest
from unittest.mock import patch


source = pathlib.Path(__file__).resolve().parents[1] / 'deploy/apply-release.py'
classes = ast.Module(body=[
    item for item in ast.parse(source.read_text()).body
    if isinstance(item, ast.ClassDef) and item.name in ('InstallStatus', 'InstallInterrupted')
], type_ignores=[])


class Tests(unittest.TestCase):
    def test_retry_is_only_used_with_a_compatible_service_type(self):
        setup = source.with_name("setup-v0.4.py")
        unit_loop, = [n for n in ast.parse(setup.read_text()).body
                      if isinstance(n, ast.For) and "cgpanel-auto-update" in ast.unparse(n.iter)]
        generated = {}

        def write(path, data):
            generated[path.name] = data

        with patch.object(pathlib.Path, 'write_text', write):
            exec(compile(ast.Module(body=[unit_loop], type_ignores=[]), str(setup), 'exec'),
                 dict(pathlib=pathlib))
        self.assertEqual(len(generated), 3)
        for name, data in generated.items():
            if name == 'cgpanel-auto-update.service':
                for directive in ('Type=exec', 'RuntimeMaxSec=2h', 'RestartForceExitStatus=75',
                                  'RestartSec=15min', 'StartLimitBurst=3'):
                    self.assertIn(directive, data.splitlines())
            else:
                self.assertIn('Type=oneshot', data.splitlines())
                self.assertNotIn('RestartForceExitStatus', data)

    def test_startup_grace_is_bounded_and_still_requires_health(self):
        tree = ast.parse(source.read_text())
        nodes = [n for n in ast.walk(tree) if isinstance(n, (ast.While, ast.Assign))
                 and 'readiness_deadline' in ast.unparse(n)]
        program = compile(ast.Module(body=nodes, type_ignores=[]), str(source), 'exec')
        for ready_at in (65, 999):
            now = [0]

            def probe(version):
                if now[0] < ready_at:
                    raise RuntimeError('waiting for agent')

            with patch('time.monotonic', lambda: now[0]), patch('time.sleep', lambda s: now.__setitem__(0, now[0]+s)):
                scope = dict(time=time, probe_health=probe, version='test', last_error=None,
                             InstallInterrupted=KeyboardInterrupt, record=lambda _: None)
                if ready_at == 65:
                    exec(program, scope)
                    self.assertEqual(now[0], 65)
                else:
                    with self.assertRaisesRegex(RuntimeError, 'health check'):
                        exec(program, scope)
                    self.assertEqual(now[0], 180)

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        self.log = []
        scope = dict(json=json, time=time, record=self.log.append, log_path=self.root / 'last-install.log')
        exec(compile(classes, str(source), 'exec'), scope)
        self.status = scope['InstallStatus']
        self.interrupted = scope['InstallInterrupted']
        self.version = self.root / 'version'
        self.version.write_text('0.7.2\n')
        self.path = self.root / 'status.json'

    def read(self):
        return json.loads(self.path.read_text())

    def test_wrapper_metadata_survives_install_and_health_check(self):
        self.path.write_text(json.dumps(dict(
            available='v0.8.0', channel='apt', checked_at=100, started_at=110,
            state='installing', error='obsolete', installed='0.6.0',
            release_url='https://github.com/ItzGlace/CGPanel/releases/tag/v0.8.0',
        )))
        status = self.status(self.root, '0.8.0', 'apt', self.version)
        status.publish('Checking', 60)
        self.assertNotIn('error', self.read())
        self.assertEqual(self.read()['installed'], '0.7.2')
        status.publish('Health check', 90)
        self.assertEqual(self.read()['state'], 'installing')
        self.assertEqual(self.read()['progress'], 90)
        status.complete()
        result = self.read()
        self.assertEqual(result['installed'], '0.8.0')
        self.assertEqual(result['checked_at'], 100)
        self.assertEqual(result['started_at'], 110)
        self.assertGreater(result['updated_at'], 110)
        self.assertEqual(result['progress'], 100)
        self.assertEqual(result['state'], 'current')
        self.assertFalse((self.root / 'installer-status.tmp').exists())
        if os.name == 'posix':
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_direct_dpkg_ignores_stale_or_invalid_status(self):
        for initial in (None, '{', '[]', '{"available":"v0.7.5","checked_at":123}',
                        '{"available":"v0.8.0","channel":"github","checked_at":123}'):
            with self.subTest(initial=initial):
                if initial is not None:
                    self.path.write_text(initial)
                status = self.status(self.root, '0.8.0', 'apt', self.version)
                status.publish('Preflight', 60)
                result = self.read()
                self.assertEqual(result['channel'], 'apt')
                self.assertEqual(result['available'], 'v0.8.0')
                self.assertTrue(result['release_url'].endswith('/v0.8.0'))
                self.assertNotIn('checked_at', result)

    def test_progress_write_failure_preserves_old_state_and_allows_recovery(self):
        status = self.status(self.root, '0.8.0', 'github', self.version)
        status.publish('Preflight', 60)
        with patch.object(pathlib.Path, 'replace', side_effect=OSError(28, 'No space left')):
            status.publish('Activating', 80)
        self.assertTrue(self.log)
        self.assertEqual(self.read()['progress'], 60)
        self.assertFalse((self.root / 'installer-status.tmp').exists())
        status.rollback = 'Previous installation restored'
        status.fail(self.interrupted('SIGTERM'))
        self.assertEqual(self.read()['state'], 'failed')
        self.assertEqual(self.read()['installed'], '0.7.2')
        self.assertEqual(self.read()['progress'], 80)
        self.assertEqual(self.read()['stage'], 'Previous installation restored')
        self.assertIn('interrupted', self.read()['error'])

    def test_root_subprocess_diagnostics_are_not_copied_into_ui(self):
        status = self.status(self.root, '0.8.0', 'apt', self.version)
        status.publish('Installing', 80)
        status.fail(RuntimeError('Failure at https://user:sensitive@repo.example/path'))
        self.assertNotIn('sensitive', self.path.read_text())
        self.assertIn('last-install.log', self.read()['error'])
        status.fail(RuntimeError('Not enough free disk space on /var/backups'))
        self.assertIn('Free disk space', self.read()['error'])


if __name__ == '__main__':
    unittest.main()
