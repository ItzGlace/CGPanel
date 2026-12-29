"""Verify synchronous deployment visibility and isolation with a disposable broker."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import time

from admin_api import BINARY, Client


def deployment_jobs(client):
    return [j for j in client.call("/api/v2/jobs") if j["kind"] == "deployment"]


def check(base, password, broker, database):
    admin, tenant, other = Client(base), Client(base), Client(base)
    for _ in range(100):
        try:
            admin.call("/healthz")
            break
        except OSError:
            time.sleep(0.05)
    admin.login("admin", password)
    tenant.login("alice", password)
    other.login("bob", password)
    alice, bob = tenant.call("/api/me")["id"], other.call("/api/me")["id"]
    secret = secrets.token_hex(16)
    create = {
        "owner": bob, "runtime": "python", "mode": "worker",
        "command": "echo " + secret, "env": {"TOKEN": secret},
    }
    tenant.call("/api/resources/apps", "POST", {**create, "name": "*"}, status=400)
    assert not deployment_jobs(admin)
    with ThreadPoolExecutor(max_workers=1) as pool:
        for name, success in [("demo", True), ("broken", False)]:
            request = pool.submit(tenant.call, "/api/resources/apps", "POST",
                                  {**create, "name": name}, 200 if success else 400)
            connection, _ = broker.accept()
            with connection:
                operation = json.loads(connection.makefile().readline())
                assert operation["action"] == "create_app" and operation["tenant"] == alice
                jobs = deployment_jobs(admin)
                active = next(j for j in jobs if j["status"] == "running")
                assert active["target"] == operation["id"] and active["owner"] == alice
                assert active["result"] == {"name": name, "runtime": "python"}
                assert active["started"] and active["finished"] is None
                assert not deployment_jobs(other)
                response = ({"ok": True, "result": {"state": "created"}} if success
                            else {"ok": False, "error": "broker diagnostic " + secret})
                connection.sendall((json.dumps(response) + "\n").encode())
            result = request.result(timeout=5)
            jobs = deployment_jobs(tenant)
            job = next(j for j in jobs if j["id"] == active["id"])
            assert secret not in json.dumps(jobs) and job["finished"] >= job["started"]
            assert job["status"] == ("succeeded" if success else "failed")
            if success:
                assert result == {"id": job["target"], "result": response["result"]}
            else:
                tenant.call("/api/v2/jobs/" + job["id"] + "/retry", "POST", {}, status=400)
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT payload FROM jobs WHERE kind='deployment'").fetchall() == [
            ("{}",), ("{}",)
        ]
    assert len(tenant.call("/api/resources/apps")) == 1
    assert not deployment_jobs(other)


with tempfile.TemporaryDirectory(prefix="cgp-deploy-") as temp, socket.socket(socket.AF_UNIX) as server:
    directory = Path(temp)
    database = directory / "panel.db"
    password = secrets.token_urlsafe(24)
    server.bind(str(directory / "agent.sock"))
    server.listen()
    server.settimeout(8)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        bind = "127.0.0.1:" + str(listener.getsockname()[1])
    env = dict(os.environ, CGPANEL_DB=str(database), CGPANEL_BIND=bind,
               CGPANEL_AGENT_SOCKET=server.getsockname(), CGPANEL_ADMIN="admin",
               CGPANEL_ADMIN_PASSWORD=password, CGPANEL_INSECURE_LOCAL="1")
    subprocess.run([str(BINARY), "bootstrap"], env=env, check=True, capture_output=True)
    env.pop("CGPANEL_ADMIN_PASSWORD")
    with sqlite3.connect(database) as db:
        db.executemany(
            "INSERT INTO users(id,username,password,role) "
            "SELECT ?,?,password,'user' FROM users WHERE username='admin'",
            [("a" * 32, "alice"), ("b" * 32, "bob")],
        )
    with (directory / "panel.log").open("wb") as log:
        process = subprocess.Popen([str(BINARY)], env=env, stdout=log, stderr=log)
        try:
            check("http://" + bind, password, server, database)
            print("PASS: synchronous deployments report running, success and failure only to authorized users")
        finally:
            process.terminate()
            process.wait(timeout=10)
