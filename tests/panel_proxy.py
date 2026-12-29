"""Proxy migration regressions and disposable Nginx TLS upgrade test."""
import http.client
import http.server
import io
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'deploy'))
import panel_proxy as proxy

INSTALL = (ROOT / 'deploy/install.sh').read_text()


def nginx_config(name):
    return INSTALL.split(f"cat > /etc/nginx/conf.d/{name} <<'EOF'\n")[1].split('EOF\n')[0]


FRESH = nginx_config('01-cgpanel.conf')
LEGACY = FRESH.replace(proxy.LIVE, '  proxy_set_header Host $host;')


class ProxyTests(unittest.TestCase):
    def test_fresh_and_migrated_are_equivalent(self):
        self.assertNotEqual(FRESH, LEGACY)
        self.assertEqual(proxy.migrate(LEGACY), FRESH)
        self.assertEqual(proxy.migrate(FRESH), FRESH)
        for setting in ['Host $http_host', 'Upgrade $http_upgrade', 'Connection $cg_connection',
                        'proxy_http_version 1.1', 'proxy_buffering off']:
            self.assertIn(setting + ';', FRESH)

    def test_preserves_custom_tls_and_unrelated_sites(self):
        other = 'server { location / { proxy_set_header Host $host; } }\n'
        custom = '/etc/letsencrypt/live/cgp-panel-ip/fullchain.pem'
        self.assertEqual(proxy.migrate(LEGACY.replace('/etc/cgpanel/panel.crt', custom) + other),
                         FRESH.replace('/etc/cgpanel/panel.crt', custom) + other)
        for text in [LEGACY + LEGACY, LEGACY.replace('2082', '9080'),
                     LEGACY.replace('proxy_read_timeout', 'proxy_buffering on;\n  proxy_read_timeout')]:
            with patch('sys.stderr', new_callable=io.StringIO) as log:
                self.assertEqual(proxy.migrate(text), text)
                self.assertIn('unchanged', log.getvalue())

    def test_validate_reload_and_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'panel.conf'
            for failure in (0, 1, None):
                path.write_bytes(LEGACY.encode())
                calls = []

                def run(args, **kw):
                    self.assertTrue(kw['check'])
                    calls.append(args)
                    if failure == len(calls) - 1:
                        self.assertEqual(path.read_text(), FRESH)
                        raise subprocess.CalledProcessError(1, args)

                with patch.object(proxy.subprocess, 'run', run):
                    if failure is None:
                        proxy.configure(path)
                    else:
                        with self.assertRaises(subprocess.CalledProcessError):
                            proxy.configure(path)
                self.assertEqual(path.read_text(), FRESH if failure is None else LEGACY)
                self.assertEqual(calls[-2:], [['nginx', '-t'], ['systemctl', 'reload', 'nginx']])
                self.assertEqual(list(Path(tmp).iterdir()), [path])

    @unittest.skipUnless(os.environ.get('CGPANEL_DISPOSABLE_TEST') == '1',
                         'Requires disposable Ubuntu Nginx container')
    def test_nginx_tls_upgrade(self):
        observed = {}

        class Origin(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_GET(self):
                observed.update(self.headers)
                observed['protocol'] = self.request_version
                self.send_response(101)
                self.send_header('Upgrade', 'websocket')
                self.send_header('Connection', 'Upgrade')
                self.end_headers()
                self.wfile.write(b'\x81\x02ok')
                self.close_connection = True

        origin = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Origin)
        threading.Thread(target=origin.serve_forever, daemon=True).start()
        self.addCleanup(origin.server_close)
        self.addCleanup(origin.shutdown)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            folder.chmod(0o755)
            cert = folder / 'panel.crt'
            subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                            '-days', '1', '-keyout', str(folder / 'panel.key'), '-out', str(cert),
                            '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'],
                           check=True, capture_output=True)
            panel = proxy.migrate(LEGACY).replace('/etc/cgpanel/', tmp + '/')
            panel = panel.replace('listen 2083 ssl; listen [::]:2083 ssl;', f'listen 127.0.0.1:{port} ssl;')
            panel = panel.replace(':2082;', f':{origin.server_port};')
            config = folder / 'nginx.conf'
            config.write_text(f'pid {folder}/nginx.pid; events {{}} http {{\n'
                              + nginx_config('00-cgpanel-limits.conf') + panel + '}\n')
            subprocess.run(['nginx', '-t', '-c', str(config)], check=True)
            nginx = subprocess.Popen(['nginx', '-c', str(config), '-g', 'daemon off;'])
            try:
                context = ssl.create_default_context(cafile=str(cert))
                client = http.client.HTTPSConnection('127.0.0.1', port, timeout=4, context=context)
                self.addCleanup(client.close)
                for _ in range(50):
                    try:
                        client.connect()
                        break
                    except ConnectionRefusedError:
                        time.sleep(.05)
                host = f'127.0.0.1:{port}'
                client.request('GET', '/api/live', headers={
                    'Origin': 'https://' + host, 'Upgrade': 'websocket', 'Connection': 'Upgrade',
                    'X-CGPanel-Client-IP': '203.0.113.41'})
                # Read directly: http.client treats 101 as an empty HTTP body.
                with client.sock.makefile('rb') as stream:
                    self.assertIn(b' 101 ', stream.readline())
                    while stream.readline() not in (b'\r\n', b''):
                        pass
                    self.assertEqual(stream.read(4), b'\x81\x02ok')
                self.assertEqual(observed['protocol'], 'HTTP/1.1')
                self.assertEqual(observed['Host'], host)
                self.assertEqual(observed['Origin'], 'https://' + host)
                self.assertEqual(observed['Upgrade'], 'websocket')
                self.assertEqual(observed['Connection'].lower(), 'upgrade')
                self.assertEqual(observed['X-CGPanel-Client-IP'], '127.0.0.1')
            finally:
                nginx.terminate()
                nginx.wait(timeout=5)


if __name__ == '__main__':
    unittest.main()
