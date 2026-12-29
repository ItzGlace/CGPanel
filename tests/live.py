#!/usr/bin/env python3
"""Run Chromium against a loopback CGPanel with its own SQLite DB and Unix broker.

Build cgpanel and install Playwright Chromium first, then run python3 tests/live.py.
No host configuration, Podman, external accounts or administrator privileges needed.
"""

from contextlib import closing
import json
import os
from pathlib import Path
import secrets
import socket
import socketserver
import sqlite3
import subprocess
import tempfile
import threading
import time

from admin_api import BINARY, Client


ALPHA, BRAVO = "1" * 32, "2" * 32
APP_A, APP_B = "a" * 32, "b" * 32
OWNERS = {APP_A: ALPHA, APP_B: BRAVO}


def populate(path):
    with closing(sqlite3.connect(path)) as db, db:
        admin = db.execute("SELECT id FROM users WHERE role='admin'").fetchone()[0]
        for uid, name in [(ALPHA, "alpha"), (BRAVO, "bravo"), ("3" * 32, "quota")]:
            db.execute(
                "INSERT INTO users(id,username,password,role) "
                "SELECT ?,?,password,'user' FROM users WHERE id=?",
                (uid, name, admin),
            )
        for app, uid in OWNERS.items():
            db.execute(
                "INSERT INTO resources(id,owner,kind,name,data) VALUES (?,?,'apps',?,?)",
                (app, uid, "app-" + app[0], '{"runtime":"python","mode":"worker"}'),
            )
            db.execute(
                "INSERT INTO jobs(id,owner,kind,target,status,created,finished,payload,result,error) "
                "VALUES (?,?,'runtime',?,'failed',unixepoch(),unixepoch(),?,?,?)",
                ("job-" + app[0], uid, app, '{"input":"private-payload"}',
                 '{"value":"private-result"}', "private-diagnostics"),
            )
    return admin


class Broker(socketserver.StreamRequestHandler):
    """Check the boundary between the HTTP server and its privileged agent."""

    def handle(self):
        self.request.settimeout(5)
        op = json.loads(self.rfile.readline())
        action, owner, rid = op["action"], op["tenant"], op["id"]
        result = {}
        if action == "app_metrics":
            apps = op["data"]["apps"]
            for app in apps:
                assert app["owner"] == OWNERS[app["id"]]
                assert owner in (app["owner"], self.server.admin)
            result = {"applications": [
                {"id": app["id"], "name": "app-" + app["id"][0], "state": "running"}
                for app in apps
            ]}
            # Even an over-broad broker result must be filtered by requested ID.
            if owner == ALPHA:
                result["applications"].append({"id": APP_B, "name": "unrelated"})
        elif action == "host_metrics":
            assert owner == self.server.admin
            result = {"cpu_percent": 12.5}
        elif action == "update_status":
            assert owner == self.server.admin
            result = {"channel": "apt", "config": {"enabled": True},
                      "status": {"state": "installing", "progress": 65}}
        elif action == "logs_app":
            assert OWNERS[rid] == owner
            result = {"output": "only-" + rid}
        elif action == "console_stream":
            # Only the valid own-app command may reach the broker.
            assert (owner, rid, op["data"]["command"]) == (ALPHA, APP_A, "pwd")
            self.server.commands += 1
            # An independent job completes while the browser remains subscribed.
            with closing(sqlite3.connect(self.server.database)) as db, db:
                db.execute(
                    "INSERT INTO jobs(id,owner,kind,target,status,created,finished) "
                    "VALUES ('job-new',?,'ide',?,'success',unixepoch(),unixepoch())",
                    (owner, rid),
                )
            self.wfile.write(b'{"type":"stdout","data":"L3dvcmtzcGFjZQo="}\n')
            self.wfile.write(b'{"type":"exit","code":0}\n')
            return
        self.wfile.write((json.dumps({"ok": True, "result": result}) + "\n").encode())


class BrokerServer(socketserver.UnixStreamServer):
    commands = 0
    failed = False

    def handle_error(self, request, client_address):
        self.failed = True
        super().handle_error(request, client_address)


def exercise(folder, broker, password, env):
    base = "http://" + env["CGPANEL_BIND"]
    with (folder / "panel.log").open("wb") as log:
        panel = subprocess.Popen([str(BINARY)], env=env, stdout=log, stderr=log)
        try:
            client = Client(base)
            for _ in range(150):
                if panel.poll() is not None:
                    raise AssertionError("Loopback panel exited")
                try:
                    client.call("/healthz")
                    break
                except OSError:
                    time.sleep(0.05)
            else:
                raise AssertionError("Loopback panel did not start")
            subprocess.run(
                ["node", str(Path(__file__).with_suffix(".cjs"))],
                env={**os.environ, "CGPANEL_BROWSER_URL": base, "CGPANEL_BROWSER_PASSWORD": password},
                check=True,
                timeout=100,
            )
        finally:
            panel.terminate()
            try:
                panel.wait(timeout=5)
            except subprocess.TimeoutExpired:
                panel.kill()
                panel.wait()
    assert not broker.failed and broker.commands == 1, "Unexpected privileged broker operation"


def main():
    with tempfile.TemporaryDirectory(prefix="cgp-live-") as directory:
        folder = Path(directory)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        password = secrets.token_urlsafe(24)
        env = {
            **os.environ,
            "CGPANEL_DB": str(folder / "panel.db"),
            "CGPANEL_ADMIN": "admin",
            "CGPANEL_BIND": f"127.0.0.1:{port}",
            "CGPANEL_INSECURE_LOCAL": "1",
            "CGPANEL_AGENT_SOCKET": str(folder / "broker.sock"),
        }
        subprocess.run(
            [str(BINARY), "bootstrap"], env={**env, "CGPANEL_ADMIN_PASSWORD": password},
            check=True, capture_output=True,
        )
        with BrokerServer(env["CGPANEL_AGENT_SOCKET"], Broker) as broker:
            broker.database = env["CGPANEL_DB"]
            broker.admin = populate(broker.database)
            thread = threading.Thread(target=broker.serve_forever, daemon=True)
            thread.start()
            try:
                exercise(folder, broker, password, env)
            finally:
                broker.shutdown()
                thread.join()
    print("PASS live browser streams, session revocation, tenant isolation and broker boundary")


if __name__ == "__main__":
    main()
