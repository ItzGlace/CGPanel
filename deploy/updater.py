#!/usr/bin/env python3
"""Root-owned stable updater. Both channels share scheduling, locking and status."""
import argparse
from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import runpy
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path('/var/lib/cgpanel-updates')
CONFIG = Path('/etc/cgpanel')
PAYLOAD = Path('/usr/share/cgpanel/payload/manifest.json')
DATABASE = Path('/var/lib/cgpanel/panel.db')
RELEASES = 'https://github.com/ItzGlace/CGPanel/releases'
MIB = 1024 * 1024
TEMPFAIL = 75  # Only transient failures before activation may trigger a timer retry.


def safe_error(output):
    output = re.sub(r'(https?://)[^\s/@]+@', r'\1[redacted]@', output, flags=re.I)
    return re.sub(r'([?&](?:token|access_token|api_key|password|secret|sig|signature)=)[^&\s]+',
                  r'\1[redacted]', output, flags=re.I)


def run(*command):
    log = ROOT / 'last-update.log'
    with log.open('a') as transcript:
        log.chmod(0o600)
        transcript.write('\nUpdate installer invocation: ' + time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime()) + '\n')
        try:
            # The installer bounds individual commands and handles cancellation.
            # A second subprocess timeout here would SIGKILL it during rollback.
            result = subprocess.run(command, check=False, capture_output=True, text=True, errors='replace')
        except subprocess.TimeoutExpired as error:
            for output in (error.stdout, error.stderr):
                if output:
                    transcript.write(safe_error(output.decode(errors='replace') if isinstance(output, bytes) else output))
            raise RuntimeError('Release installation timed out; details: ' + str(log)) from error
        transcript.write(safe_error(result.stdout or ''))
        transcript.write(safe_error(result.stderr or ''))
    if result.returncode:
        detail = safe_error((result.stderr or result.stdout or 'No installer output was returned').strip())[-650:]
        raise RuntimeError(f'Release installation failed (exit {result.returncode}): {detail}\n'
                           f'See {ROOT / "last-install.log"} and {log}')
    return result


def version(value):
    if not isinstance(value, str) or not re.fullmatch(r'v?[0-9]+\.[0-9]+\.[0-9]+', value):
        raise ValueError('Only stable semantic release versions are supported')
    return tuple(map(int, value.removeprefix('v').split('.')))


def channel():
    marker = CONFIG / 'package-channel'
    if marker.exists():
        if marker.read_text().strip() != 'apt':
            raise RuntimeError(f'Unknown package channel. Check {marker} before retrying.')
        return 'apt'
    if PAYLOAD.exists():
        raise RuntimeError(f'Missing {marker} on a packaged installation. Repair the APT configuration.')
    return 'github'


def auto_enabled():
    try:
        enabled = json.loads((CONFIG / 'updates.json').read_text())['enabled']
        if isinstance(enabled, bool):
            return enabled
    except (OSError, ValueError, KeyError, TypeError):
        pass
    raise RuntimeError('Automatic update preference is invalid. Save it in Panel updates.')


def require_space(path, amount):
    # Leave room for the host even before the installer's full snapshot preflight.
    free = shutil.disk_usage(path).free
    required = amount + 1024 * MIB
    if free < required:
        raise RuntimeError(f'Not enough free disk space on {path}: {free // MIB} MiB available, '
                           f'{(required + MIB - 1) // MIB} MiB needed. Free space before retrying.')


class Update:
    def __init__(self, mode):
        self.mode = mode
        self.status = {'started_at': int(time.time())}
        try:
            previous = json.loads((ROOT / 'status.json').read_text())
            if isinstance(previous, dict):
                for key in ('checked_at', 'updated_at'):
                    if isinstance(previous.get(key), int):
                        self.status[key] = previous[key]
        except (OSError, ValueError):
            pass

    def report(self, state, stage, progress, **fields):
        self.status.update(state=state, stage=stage, progress=progress, **fields)
        temporary = ROOT / 'status.tmp'
        temporary.write_text(json.dumps(self.status))
        temporary.chmod(0o600)
        temporary.replace(ROOT / 'status.json')

    def discover(self, candidate, notes=''):
        tag = 'v' + candidate
        newer = version(candidate) > version(self.status['installed'])
        self.status.update(available=tag, release_url=RELEASES + '/tag/' + tag,
                           checked_at=int(time.time()))
        if notes:
            self.status['release_notes'] = notes[:6000]
        if self.mode == '--check' or not newer:
            self.report('available' if newer else 'current',
                        'Update available' if newer else 'No newer version in this channel', 100)
            return False
        return self.ready()

    def ready(self):
        # Administrators can disable auto-install while a download is in flight.
        if self.mode == '--auto' and not auto_enabled():
            self.report('available', 'Automatic installation disabled', 100)
            return False
        if channel() != self.status['channel']:
            raise RuntimeError('Update channel changed during the check. Check again.')
        with closing(sqlite3.connect(DATABASE.as_uri() + '?mode=ro', uri=True)) as db:
            if db.execute("SELECT 1 FROM jobs WHERE status='running' LIMIT 1").fetchone():
                self.report('deferred', 'Waiting for background jobs', 0,
                            error='Background jobs are running. Retry after they finish.')
                return False
        return True

    def complete(self, candidate):
        if (CONFIG / 'version').read_text().strip() != candidate:
            raise RuntimeError('The package command returned success but the expected version is not active. '
                               'Check the service journal and /var/lib/cgpanel-updates/last-install.log.')
        self.report('current', 'Update installed and health checks passed', 100,
                    installed=candidate, updated_at=int(time.time()))

    def execute(self, apt_only=False):
        try:
            if self.mode == '--auto' and not auto_enabled():
                return 0
            self.status['channel'] = channel()
            self.status['installed'] = (CONFIG / 'version').read_text().strip()
            version(self.status['installed'])
            self.report('checking', 'Checking for stable updates', 5)
            if self.status['channel'] == 'apt':
                runpy.run_path(str(Path(__file__).with_name('apt-updater.py')))['update'](self)
            elif apt_only:
                raise RuntimeError('This installation does not use APT.')
            else:
                github_update(self)
            if self.status['state'] == 'deferred' and self.mode == '--auto':
                return TEMPFAIL
            return 0
        except Exception as error:
            message = safe_error(str(error) or type(error).__name__)[:1000]
            print(message, file=sys.stderr)
            # A postinst failure may have already recorded a rollback outcome.
            # Do not overwrite that evidence with a generic apt-get exit message.
            try:
                last = json.loads((ROOT / 'status.json').read_text())
                if (self.status.get('state') == 'installing' and last.get('state') == 'failed'
                        and last.get('available') == self.status.get('available')):
                    return 1
            except (OSError, ValueError, AttributeError):
                pass
            transient = isinstance(error, (TimeoutError, ConnectionError)) and self.status.get('state') != 'installing'
            self.report('failed', self.status.get('stage', 'Checking update settings'),
                        self.status.get('progress', 0), error=message)
            return TEMPFAIL if transient and self.mode == '--auto' else 1


def fetch(url, limit, *, destination=None, task=None, size=None):
    """Retry only interrupted/transient requests. A retry truncates any partial file."""
    request = urllib.request.Request(url, headers={
        'User-Agent': 'CGPanel-updater',
        'Accept': 'application/vnd.github+json' if url.startswith('https://api.github.com/') else 'application/octet-stream',
    })
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                if not response.geturl().startswith('https://'):
                    raise RuntimeError('Refusing an insecure release redirect')
                length = int(response.headers.get('Content-Length', -1))
                if length > limit:
                    raise ValueError('Download exceeds maximum size')
                if destination is None:
                    data = response.read(limit + 1)
                    if len(data) > limit:
                        raise ValueError('Download exceeds maximum size')
                    if length >= 0 and len(data) != length:
                        raise ConnectionError('Interrupted response')
                    return data
                received = 0
                digest = hashlib.sha256()
                with destination.open('wb') as output:
                    while chunk := response.read(MIB):
                        received += len(chunk)
                        if received > limit:
                            raise ValueError('Download exceeds maximum size')
                        digest.update(chunk)
                        output.write(chunk)
                        percent = min(100, received * 100 // size)
                        task.report('downloading', f'Downloading release ({percent}%)', 15 + percent * 35 // 100)
                if received != size or (length >= 0 and received != length):
                    raise ConnectionError('Interrupted download')
                return digest.hexdigest()
        except urllib.error.HTTPError as error:
            if error.code not in (408, 429, 500, 502, 503, 504):
                raise
            detail = f'HTTP {error.code}'
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.IncompleteRead) as error:
            detail = str(error)
        if attempt == 2:
            raise ConnectionError(f'Unable to download the release after three attempts ({detail}). '
                                  'Check connectivity and retry.')
        if task:
            task.report('downloading', 'Download interrupted. Retrying…', 15)
        time.sleep(2 ** attempt)


def extract(bundle, payload, candidate):
    with tarfile.open(bundle) as source:
        total = 0
        for index, member in enumerate(source):
            path = PurePosixPath(member.name)
            total += member.size
            if (index >= 10000 or total > 512 * MIB or path.is_absolute() or '..' in path.parts
                    or not (member.isdir() or member.isfile())):
                raise ValueError('Unsafe or oversized archive member')
        require_space(ROOT, total)
        source.extractall(payload, filter='data')
    manifest = json.loads((payload / 'manifest.json').read_text())
    if manifest.get('version') != candidate or manifest.get('platform') != 'ubuntu-24.04-x86_64':
        raise ValueError('Manifest release or platform mismatch')
    for name in ('cgpanel', 'cgpanel-agent', 'cgpanel-workspace', 'cgpanel-egress', 'cgpanel-acme-hook'):
        if not (payload / 'bin' / name).is_file():
            raise ValueError(f'Incomplete release: {name} is missing')


def github_update(task):
    try:
        release = json.loads(fetch('https://api.github.com/repos/ItzGlace/CGPanel/releases/latest', 2 * MIB))
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
        task.report('no_stable_release', 'No stable release available', 100, checked_at=int(time.time()),
                    error='No published stable release is available yet. Prereleases are not installed.')
        return
    tag = release['tag_name']
    version(tag)
    if not tag.startswith('v') or release.get('prerelease') or release.get('draft'):
        raise ValueError('Only published stable releases are accepted')
    candidate = tag.removeprefix('v')
    if not task.discover(candidate, release.get('body')):
        return
    if platform.machine() != 'x86_64':
        raise RuntimeError('This release updater currently supports x86_64')
    asset = f'CGPanel-{tag}-linux-x86_64.tar.gz'
    names = {item['name']: item for item in release['assets']}
    if asset not in names or 'SHA256SUMS' not in names:
        raise RuntimeError('Release does not provide a binary update bundle and checksums')
    size = names[asset]['size']
    if not 0 < size <= 128 * MIB:
        raise ValueError('Release bundle size is outside the supported range')
    require_space(ROOT, size)
    task.report('downloading', 'Downloading release checksums', 10)
    base = f'{RELEASES}/download/{tag}/'
    sums = fetch(base + 'SHA256SUMS', 65536).decode()
    matches = re.findall(r'^([0-9a-f]{64}) [ *]' + re.escape(asset) + '$', sums, re.M)
    if len(matches) != 1:
        raise ValueError('Expected exactly one SHA-256 checksum for the selected release')
    with tempfile.TemporaryDirectory(prefix='release-', dir=ROOT) as staging:
        bundle = Path(staging) / 'release.tar.gz'
        actual = fetch(base + asset, 128 * MIB, destination=bundle, task=task, size=size)
        task.report('downloading', 'Verifying release bundle', 52)
        if actual != matches[0]:
            raise ValueError('Update checksum verification failed. No files were installed.')
        payload = Path(staging) / 'payload'
        extract(bundle, payload, candidate)
        if not task.ready():
            return
        task.report('installing', 'Preparing release installer', 55)
        run('python3', str(payload / 'deploy/apply-release.py'), str(payload))
        task.complete(candidate)


def main(apt_only=False):
    import fcntl
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    for mode in ('--check', '--apply', '--auto'):
        modes.add_argument(mode, dest='mode', action='store_const', const=mode)
    mode = parser.parse_args().mode
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, exist_ok=True)
    with (ROOT / 'lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # An external dpkg installation or orphaned installer owns this lock.
            with (ROOT / 'installer.lock').open('a') as installer:
                fcntl.flock(installer, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('Another update is in progress. Retry after it finishes.', file=sys.stderr)
            return TEMPFAIL
        return Update(mode).execute(apt_only)


if __name__ == '__main__':
    sys.exit(main())
