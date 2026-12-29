"""Check kernel counters and service continuity on a fresh hosted VM only."""
import http.client
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack


def run(*args, timeout=8, **kwargs):
    return subprocess.run(args, capture_output=True, check=True, text=True,
                          timeout=timeout, **kwargs).stdout.strip()


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def http_get(number, path):
    conn = http.client.HTTPConnection("127.0.0.1", number, timeout=3)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        assert response.status == 200, response.status
        return response.read()
    finally:
        conn.close()


def events(group):
    return {k: int(v) for k, v in (line.split() for line in
            (group / "memory.events").read_text().splitlines())}


def check_group(group, memory_mb, pids, cpu_millis, high_pct=85):
    def value(key):
        return (group / key).read_text().strip()

    for key, expected in {
        "memory.max": memory_mb << 20,
        "memory.high": (memory_mb * high_pct // 100) << 20,
        "pids.max": pids,
        "memory.swap.max": 0,
    }.items():
        assert value(key) == str(expected), (group, key, value(key), expected)
    quota, period = map(int, value("cpu.max").split())
    assert quota * 1000 == period * cpu_millis, (group, quota, period)


def database(stack, image, variable, executable, *query):
    name = "cgpanel-test-" + secrets.token_hex(6)
    password = secrets.token_hex(24)
    run("docker", "run", "-d", "--rm", "--network=none", "--name", name,
        "--memory=512m", "--pids-limit=256", "-e", variable, image,
        timeout=150, env={**os.environ, variable: password})
    stack.callback(run, "docker", "rm", "-f", name, timeout=30)
    pid = run("docker", "inspect", "-f", "{{.State.Pid}}", name)
    # Wait past the temporary server used by the official images for initialization.
    for _ in range(180):
        if Path(f"/proc/{pid}/comm").read_text().strip() == executable:
            break
        time.sleep(.5)
    else:
        raise RuntimeError(f"{image} did not finish initialization")

    def probe():
        assert run("docker", "exec", "-e", "MYSQL_PWD", name, *query,
                   env={**os.environ, "MYSQL_PWD": password}) == "42"

    return probe


def exercise(tenant, worker, sibling, web_port):
    account = pwd.getpwnam("cg_" + tenant[:20])
    runtime = f"/run/user/{account.pw_uid}"
    group = Path(f"/sys/fs/cgroup/user.slice/user-{account.pw_uid}.slice")
    workspace = Path(account.pw_dir, "apps", worker)

    def app_pid(app):
        pid = int(run("runuser", "-u", account.pw_name, "--", "env", "-i",
                      "PATH=/usr/bin:/bin", f"USER={account.pw_name}",
                      f"XDG_CONFIG_HOME={account.pw_dir}/.config",
                      f"HOME={account.pw_dir}", f"XDG_RUNTIME_DIR={runtime}",
                      f"DBUS_SESSION_BUS_ADDRESS=unix:path={runtime}/bus",
                      "podman", "inspect", "--format", "{{.State.Pid}}", "cgp_" + app,
                      cwd="/"))
        assert pid > 1
        path = Path(f"/proc/{pid}/cgroup").read_text().strip().removeprefix("0::/")
        leaf = Path("/sys/fs/cgroup", path)
        assert leaf.is_relative_to(group) and leaf != group, leaf
        while leaf != group and (leaf / "memory.max").read_text().strip() == "max":
            leaf = leaf.parent
        assert leaf != group, "Missing container cgroup"
        check_group(leaf, 128, 128, 500, 99 if app == worker else 85)
        return pid

    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        root = Path(tmp)
        root.chmod(0o711)
        user = pwd.getpwnam("nobody")
        data = root / "data"
        data.mkdir(mode=0o700)
        os.chown(data, user.pw_uid, user.pw_gid)
        binary = shutil.copy("target/debug/cgpanel", root)
        panel_port, ssh_port = port(), port()
        panel = stack.enter_context(subprocess.Popen(
            [binary], cwd=data, user=user.pw_uid, group=user.pw_gid, extra_groups=[],
            env={"CGPANEL_BIND": f"127.0.0.1:{panel_port}", "CGPANEL_DB": "panel.db",
                 "CGPANEL_AGENT_SOCKET": str(data / "unavailable.sock")}))
        stack.callback(panel.terminate)
        key = root / "host"
        run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key)
        ssh = stack.enter_context(subprocess.Popen([
            "/usr/sbin/sshd", "-D", "-e", "-o", "LogLevel=ERROR", "-f", "/dev/null", "-h", key,
            "-p", str(ssh_port), "-o", "ListenAddress=127.0.0.1",
            "-o", "PasswordAuthentication=no", "-o", "PubkeyAuthentication=no",
            "-o", "KbdInteractiveAuthentication=no", "-o", f"PidFile={root}/sshd.pid"]))
        stack.callback(ssh.terminate)
        maria = database(stack, "mariadb:11", "MARIADB_ROOT_PASSWORD", "mariadbd",
                         "mariadb", "-uroot", "-BN", "-e", "SELECT 42")
        pg = database(stack, "postgres:16", "POSTGRES_PASSWORD", "postgres",
                      "psql", "-U", "postgres", "-Atc", "SELECT 42")

        def healthy():
            assert panel.poll() is None and ssh.poll() is None
            assert json.loads(http_get(panel_port, "/healthz"))["status"] == "ok"
            assert http_get(int(web_port), "/")
            assert (root / "host.pub").read_text().split()[1] in run(
                "ssh-keyscan", "-T", "3", "-t", "ed25519", "-p", str(ssh_port), "127.0.0.1")
            maria()
            pg()

        for _ in range(30):
            try:
                healthy()
                break
            except (subprocess.CalledProcessError, OSError):
                time.sleep(.5)
        else:
            raise RuntimeError("Service checks failed before test")
        check_group(group, 1024, 512, 1500)
        old, neighbor = app_pid(worker), app_pid(sibling)
        assert (workspace / ".ready").exists()
        before = events(group)
        (workspace / ".request").touch(mode=0o644)
        deadline = time.monotonic() + 150
        checks = 0
        while time.monotonic() < deadline:
            healthy()
            checks += 1
            assert not (workspace / ".overrun").exists(), "Worker exceeded its memory limit"
            if (workspace / ".recovered").exists():
                break
            time.sleep(.2)
        else:
            raise RuntimeError(f"Worker failed to recover; events {before} -> {events(group)}")
        after = events(group)
        assert after["oom_kill"] == before["oom_kill"] + 1, (before, after)
        assert after["high"] > before["high"], (before, after)
        # Podman may reset the delegated scope on restart. Allow the real
        # broker one observation cycle to repair it while checking services.
        deadline = time.monotonic() + 35
        while True:
            healthy()
            checks += 1
            try:
                replacement = app_pid(worker)
                break
            except AssertionError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(1)
        assert replacement != old and app_pid(sibling) == neighbor
        assert events(group)["oom_kill"] == after["oom_kill"]
        healthy()
        print(f"PASS: one cgroup OOM, recovered worker, {checks} concurrent checks of "
              "CGPanel, OpenSSH, PostgreSQL, MariaDB and sibling website", flush=True)


if __name__ == "__main__":
    if (not __debug__ or os.environ.get("CGPANEL_DISPOSABLE_TEST") != "1"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or os.environ.get("GITHUB_ACTIONS") != "true"):
        sys.exit("Run only via tests/resource_exhaustion.sh")
    exercise(*sys.argv[1:])
