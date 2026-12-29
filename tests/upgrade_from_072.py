#!/usr/bin/env python3
"""Native 0.7.2 installation and signed APT upgrade in an offline Ubuntu container.

Run through upgrade_from_072.sh. Both CGPanel daemons, PostgreSQL, SQLite,
Nginx, setup scripts, APT and dpkg are real. Systemd, kernel configuration and
building an unrelated egress image use disposable adapters.
"""
from contextlib import closing
import functools
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import threading
import time
import urllib.request

if (not __debug__ or os.environ.get("CGPANEL_DISPOSABLE_TEST") != "1"
        or not Path("/.dockerenv").exists() or Path("/etc/cgpanel").exists()):
    raise SystemExit("Requires a fresh, disposable Docker container")

version = os.environ["CGPANEL_UPGRADE_NEW_VERSION"]
fixture = Path("/tmp/cgpanel-upgrade-fixture")
database = Path("/var/lib/cgpanel/panel.db")
status = Path("/var/lib/cgpanel-updates/status.json")
updater = Path("/usr/local/lib/cgpanel/updater.py")
panel = Path("/usr/local/bin/cgpanel")
sources = fixture / "sources.list"
os.environ.update(CGPANEL_TEST_START_AGENT="1", DEBIAN_FRONTEND="noninteractive")


def run(*args):
    subprocess.run(args, timeout=240, check=True)


def command_adapter(name, body):
    command = Path("/usr/local/bin") / name
    command.write_text("#!/bin/sh\nset -e\n" + body + "\n")
    command.chmod(0o755)


def verify_version(expected):
    package = subprocess.check_output(
        ["dpkg-query", "-W", "-f=${Status} ${Version}", "cgpanel"], text=True)
    assert package == "install ok installed " + expected, package
    assert Path("/etc/cgpanel/package-channel").read_text().strip() == "apt"
    assert Path("/etc/cgpanel/version").read_text().strip() == expected
    for _ in range(150):
        try:
            with urllib.request.urlopen("http://127.0.0.1:2082/healthz", timeout=2) as reply:
                health = json.load(reply)
            if health["status"] == "ok" and health["version"] == expected:
                return
        except OSError:
            pass
        time.sleep(0.1)
    raise AssertionError("Panel did not serve expected version " + expected)


def agent(operation, admin, **data):
    request = dict(action=operation, tenant=admin, id=admin, data=data)
    for _ in range(150):
        try:
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(5)
                client.connect("/run/cgpanel/agent.sock")
                client.sendall((json.dumps(request) + "\n").encode())
                result = json.loads(client.makefile().readline())
                assert result["ok"], result
                return result["result"]
        except (FileNotFoundError, ConnectionRefusedError):
            time.sleep(0.1)
    raise AssertionError("Broker was not ready")


def digest(path):
    with path.open("rb") as binary:
        return hashlib.file_digest(binary, "sha256").hexdigest()


def exercise(repository):
    # Keep the published archive key and the CI signing key scoped to separate
    # sources. CI never needs the archive's private signing material.
    base = f"http://127.0.0.1:{repository.server_port}"
    sources.write_text(f"deb [signed-by=/project/deploy/cgpanel-archive-keyring.gpg] {base}/baseline ./\n")
    config = fixture / "apt.conf"
    # apt-get sanitizes PATH before invoking maintainer scripts. Keep the
    # offline container's service adapters visible inside real dpkg as well.
    config.write_text(f'Dir::Etc::sourcelist "{sources}";\nDir::Etc::sourceparts "-";\n'
                      'DPkg::Path "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";\n')
    os.environ["APT_CONFIG"] = str(config)
    run("apt-get", "-o", "APT::Update::Error-Mode=any", "update")
    run("apt-get", "install", "-y", "cgpanel=0.7.2")
    run("cgpanel-setup", "--dedicated-host", "--public-ip", "192.0.2.10")
    verify_version("0.7.2")
    original_binary = digest(panel)
    assert original_binary == digest(Path("/usr/share/cgpanel/payload/bin/cgpanel"))
    with closing(sqlite3.connect(database)) as db:
        admin, = db.execute("SELECT id FROM users WHERE role='admin'").fetchone()
    agent("update_configure", admin, action="settings", enabled=False)
    run("python3", updater, "--check")
    assert json.loads(status.read_text())["state"] == "current"

    with sources.open("a") as output:
        output.write(f"deb [signed-by=/project/target/apt-test/cgpanel-archive-keyring.gpg] {base}/candidate ./\n")
    run("python3", updater, "--check")
    discovered = json.loads(status.read_text())
    assert discovered["state"] == "available" and discovered["channel"] == "apt", discovered
    assert discovered["installed"] == "0.7.2" and discovered["available"] == "v" + version
    run("python3", updater, "--auto")
    verify_version("0.7.2")  # The old automatic updater must respect opt-out.
    if os.environ["CGPANEL_UPDATER_MODE"] == "candidate":
        # Independently exercise the new updater against the installed 0.7.2
        # host. The original run above always uses the unmodified old updater.
        check = Path("/project/deploy/updater.py")
        run("python3", check, "--check")
        assert json.loads(status.read_text())["state"] == "available"
        agent("update_configure", admin, action="settings", enabled=True)
        try:
            run("python3", check, "--auto")
        finally:
            agent("update_configure", admin, action="settings", enabled=False)
    else:
        run("python3", updater, "--apply")
    verify_version(version)
    assert digest(panel) == digest(Path("/usr/share/cgpanel/payload/bin/cgpanel"))
    snapshot, = Path("/var/backups").glob("cgpanel-*/outcome.json")
    assert json.loads(snapshot.read_text())["version"] == version
    assert digest(snapshot.parent / "bin/cgpanel") == original_binary
    assert (snapshot.parent / "host-config.tar").stat().st_size > 0
    assert (snapshot.parent / "registry.json").is_file()
    for path in [snapshot.parent / "panel.db", database]:
        with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as db:
            assert db.execute("SELECT id FROM users WHERE role='admin'").fetchall() == [(admin,)]
            assert db.execute("PRAGMA quick_check").fetchone() == ("ok",)
    assert agent("update_status", admin)["config"]["enabled"] is False
    run("python3", updater, "--auto")
    run("python3", updater, "--check")
    current = agent("update_status", admin)
    assert current["installed"] == version and current["status"]["channel"] == "apt", current
    assert current["status"]["state"] == "current" and current["status"]["available"] == "v" + version
    run("nginx", "-t")
    print(f"PASS: archive-signed 0.7.2 setup → CI-signed {version} via the {os.environ['CGPANEL_UPDATER_MODE']} updater, "
          "administrator preference and data retained, snapshot verified, panel and broker healthy")


fixture.mkdir()
root = fixture / "repository"
root.mkdir()
(root / "baseline").symlink_to("/baseline")
(root / "candidate").symlink_to("/project/target/apt-test")
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=root)
with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as repository:
    threading.Thread(target=repository.serve_forever, daemon=True).start()
    shutil.copy2("/project/tests/upgrade_service_adapter.py", "/usr/local/bin/systemctl")
    Path("/usr/local/bin/systemctl").chmod(0o755)
    command_adapter("sysctl", '[ "$1" = --system ]')
    command_adapter("nft", """case "$1" in
        list) cat /etc/cgpanel/firewall.nft ;;
        -f) if [ "$2" = - ]; then cat >/dev/null; fi ;;
        -c|add|delete) ;;
        *) exit 1 ;;
    esac""")
    command_adapter("podman", """case "$1" in
        build) test -f "$4/Containerfile" ;;
        save) test "$2" = -o && touch "$3" ;;
        *) exit 1 ;;
    esac""")
    # Some releases of APT enforce a compile-time dpkg PATH. Install the
    # same adapters inside this throwaway, network-isolated container only.
    for path in ("/usr/bin/systemctl", "/usr/sbin/nft", "/usr/sbin/sysctl"):
        binary = Path(path)
        if binary.is_file() and not binary.is_symlink():
            shutil.copy2(Path("/usr/local/bin") / binary.name, binary)
    Path("/run/sshd").mkdir(exist_ok=True)
    Path("/run/cgpanel").mkdir(exist_ok=True)
    run("ssh-keygen", "-A")
    run("pg_ctlcluster", "16", "main", "start")
    run("nginx")
    try:
        exercise(repository)
    except Exception:
        for log in [fixture / "agent.log", fixture / "panel.log", status.parent / "last-install.log"]:
            if log.exists():
                print(log.name, log.read_text(errors="replace")[-3000:])
        raise
    finally:
        repository.shutdown()
