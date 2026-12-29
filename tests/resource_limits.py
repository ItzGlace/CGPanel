"""Allocation permissions and persistence against a loopback panel and fake broker."""
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from admin_api import Client, BINARY


def main():
    with tempfile.TemporaryDirectory(prefix='cgpanel-limits-') as directory:
        folder = Path(directory)
        database = folder / 'panel.db'
        path = str(folder / 'broker.sock')
        tenant, other, app, foreign = (c * 32 for c in 'abcd')
        limits = dict(memory_mb=512, cpu_millis=1000, disk_mb=1024,
                      pids_max=128, memory_high_pct=85, swap_mb=0, limits_locked=False)
        changes = []
        broker = socket.socket(socket.AF_UNIX)
        broker.bind(path)
        broker.listen()

        def serve():
            while True:
                try:
                    connection, _ = broker.accept()
                except OSError:
                    return
                with connection:
                    op = json.loads(connection.makefile().readline())
                    reply = {'ok': True, 'result': {}}
                    if op['action'] in ('allocation_configure', 'budget_configure', 'create_app'):
                        changes.append(op)
                        if op['data'].get('memory_mb') == 9999:
                            reply = {'ok': False, 'error': 'Account memory_mb budget exceeded'}
                        elif op['action'] == 'allocation_configure':
                            limits.update({k: op['data'][k] for k in limits if k in op['data']})
                            reply['result']['applications'] = [
                                {'id': app, 'limits': {**limits, 'transfer_user': 'forbidden'}}]
                    connection.sendall((json.dumps(reply) + '\n').encode())

        threading.Thread(target=serve, daemon=True).start()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        password = secrets.token_urlsafe(24)
        env = {**os.environ, 'CGPANEL_DB': str(database), 'CGPANEL_ADMIN': 'admin',
               'CGPANEL_ADMIN_PASSWORD': password, 'CGPANEL_BIND': f'127.0.0.1:{port}',
               'CGPANEL_INSECURE_LOCAL': '1', 'CGPANEL_AGENT_SOCKET': path}
        subprocess.run([str(BINARY), 'bootstrap'], env=env, check=True, capture_output=True)
        env.pop('CGPANEL_ADMIN_PASSWORD')
        with (folder / 'server.log').open('wb') as log:
            panel = subprocess.Popen([str(BINARY)], env=env, stdout=log, stderr=log)
            try:
                admin = Client(f'http://127.0.0.1:{port}')
                for _ in range(100):
                    try:
                        admin.call('/healthz')
                        break
                    except OSError:
                        time.sleep(.05)
                admin.login('admin', password)
                with sqlite3.connect(database) as db:
                    for uid, name, rid in [(tenant, 'first', app), (other, 'second', foreign)]:
                        db.execute("INSERT INTO users(id,username,password,role) "
                                   "SELECT ?,?,password,'user' FROM users WHERE username='admin'",
                                   (uid, name))
                        db.execute("INSERT INTO resources(id,owner,kind,name,data) "
                                   "VALUES(?,?,'apps',?,?)", (rid, uid, name, json.dumps(limits)))
                user = Client(admin.base)
                user.login('first', password)
                budget_url = f'/api/v5/users/{tenant}/budget'
                url = f'/api/v5/apps/{app}/limits'
                base = dict(memory_mb=2048, cpu_millis=2000, disk_mb=4096)
                create = dict(name='test', runtime='python', mode='worker')
                user.call(f'/api/v5/users/{other}/budget', status=403)
                user.call(budget_url, 'POST', base, status=403)
                user.call(f'/api/v5/apps/{foreign}/limits', 'POST', base, status=404)
                for key, value in [('administrator', True), ('pids_max', 256), ('swap_mb', 1),
                                   ('memory_high_pct', 95), ('limits_locked', False)]:
                    user.call(url, 'POST', {key: value}, status=403)
                    user.call('/api/resources/apps', 'POST', {**create, key: value}, status=403)
                for invalid in [{'memory_mb': '512'}, {'cpu_millis': 0}, {'disk_mb': 127},
                                {'pids_max': 32769}, {'swap_mb': -1}, {'memory_high_pct': 100},
                                {'memory_high_pct': 49}, {'pids_max': None}, {'swap_mb': 0.1},
                                {'limits_locked': 'false'}, {'owner': other}, {}]:
                    admin.call(url, 'POST', invalid, status=400)
                admin.call(budget_url, 'POST', {'memory_mb': 128}, status=400)
                admin.call(budget_url, 'POST', {**base, 'limits_locked': True}, status=400)
                assert not changes, 'Rejected limits must never reach the broker'
                admin.call(budget_url, 'POST', base)
                assert changes[-1]['data'] == {**base, 'administrator': True}
                user.call(url, 'POST', {'memory_mb': 384})
                assert changes[-1]['data'] == {'memory_mb': 384}
                admin.call(url, 'POST', {'limits_locked': True, 'pids_max': 64, 'swap_mb': 128})
                assert changes[-1]['data']['administrator'] is True
                user.call(url, 'POST', {'memory_mb': 512}, status=403)
                assert len(changes) == 3
                admin.call(url, 'POST', {'memory_mb': 9999}, status=400)
                assert user.call('/api/resources/apps')[0]['data'] == limits
                assert limits['memory_mb'] == 384 and limits['pids_max'] == 64
                admin.call(url, 'POST', {'limits_locked': False})
                user.call(url, 'POST', {'cpu_millis': 500})
                assert user.call('/api/resources/apps')[0]['data'] == limits
                print('PASS resource policy, owner isolation, partial updates and broker errors')
            finally:
                panel.terminate()
                panel.wait(timeout=10)
                broker.close()


if __name__ == '__main__':
    main()
