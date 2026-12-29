#!/usr/bin/env python3
"""Signed APT adapter for updater.py. Never substitute a GitHub download."""
import os
from pathlib import Path
import re
import subprocess
import sys

from package_manager import apt_commands

OPTIONS = ['-o', 'APT::Update::Error-Mode=any',
           '-o', 'APT::Get::AllowUnauthenticated=false',
           '-o', 'Acquire::AllowInsecureRepositories=false',
           '-o', 'Acquire::Retries=2',
           '-o', 'Acquire::http::Timeout=30', '-o', 'Acquire::https::Timeout=30']


def query(*command):
    result = subprocess.run(command, text=True, capture_output=True, timeout=60, errors='replace',
                            env={**os.environ, 'LC_ALL': 'C'})
    if result.returncode:
        raise RuntimeError(f'{command[0]} could not read CGPanel package metadata. '
                           'Check apt-cache policy cgpanel and sudo dpkg --audit.')
    return result.stdout.strip()


def installed(expected):
    status = query('dpkg-query', '-W', '--showformat=${Status} ${Version}', 'cgpanel')
    if status not in ('install ok installed ' + expected, 'hold ok installed ' + expected):
        raise RuntimeError('CGPanel package configuration is incomplete or the active version differs '
                           'from dpkg. Inspect sudo dpkg --audit and last-install.log before retrying '
                           'sudo dpkg --configure cgpanel.')
    return status.startswith('hold ')


def candidate():
    # policy can return the *installed* version even with no repository at all.
    # Require the selected version to be offered by an actual package index.
    policy = query('apt-cache', 'policy', 'cgpanel')
    selected = re.search(r'^\s*Candidate:\s*([0-9]+\.[0-9]+\.[0-9]+)\s*$', policy, re.M)
    indexes = query('apt-cache', 'madison', 'cgpanel')
    if selected:
        for line in indexes.splitlines():
            fields = [field.strip() for field in line.split('|')]
            if (len(fields) == 3 and fields[:2] == ['cgpanel', selected[1]]
                    and fields[2].endswith('Packages')):
                return selected[1]
    raise RuntimeError('No stable CGPanel candidate from an APT package index. Check the signed '
                       'CGPanel source, keyring and apt-cache policy cgpanel.')


def check_space(package):
    from updater import require_space
    metadata = query('apt-cache', 'show', package)
    compressed = re.search(r'^Size:\s*([0-9]+)$', metadata, re.M)
    unpacked = re.search(r'^Installed-Size:\s*([0-9]+)$', metadata, re.M)
    if not compressed or not unpacked:
        raise RuntimeError('Missing package sizes in the CGPanel index. Refresh the signed repository.')
    cache = Path('/var/cache/apt/archives')
    payload = Path('/usr/share/cgpanel')
    download_size = int(compressed[1])
    payload_size = int(unpacked[1]) * 1024
    require_space(cache, download_size)
    require_space(payload, payload_size + (download_size if cache.stat().st_dev == payload.stat().st_dev else 0))


def update(task):
    from updater import ROOT, safe_error

    def log(message, **_):
        if message.startswith('Waiting for'):
            task.report('waiting', 'Waiting for the package manager', task.status['progress'])
        path = ROOT / 'last-update.log'
        with path.open('a') as transcript:
            path.chmod(0o600)
            transcript.write(safe_error(message).rstrip() + '\n')

    def apt(command, state, stage, progress, configuring=False):
        def prepare():
            if configuring and not task.ready():
                raise Deferred()
            task.report(state, stage, progress)

        try:
            apt_commands([[*command, *OPTIONS]], log=log, configuring=configuring, before_run=prepare)
        except subprocess.TimeoutExpired as error:
            raise TimeoutError('APT download timed out. Check connectivity and retry.') from error
        except RuntimeError as error:
            # Do not send arbitrary package hook output to panel clients.
            if configuring:
                raise RuntimeError('APT installation failed. Check sudo dpkg --audit and '
                                   '/var/lib/cgpanel-updates/last-update.log before retrying.') from error
            extra = safe_error(str(error))[-600:]
            raise RuntimeError('APT failed. Check configured repository signatures, connectivity '
                               'and free disk space. See last-update.log.\n' + extra) from error

    held = installed(task.status['installed'])
    apt(['update'], 'checking', 'Refreshing signed APT indexes', 10)
    target = candidate()
    if not task.discover(target):
        return
    if held:
        task.report('deferred', 'CGPanel package is held', 0, error='Review the hold with apt-mark showhold.')
        return
    package = 'cgpanel=' + target
    check_space(package)
    command = ['install', '--only-upgrade', '--no-remove', '-y', package]
    apt([*command, '--download-only'], 'downloading', 'Downloading and verifying packages', 25)
    try:
        apt([*command, '--no-download'], 'installing', 'Installing verified APT package', 55, configuring=True)
    except Deferred:
        return
    installed(target)
    task.complete(target)


class Deferred(Exception):
    """The administrator or a running job deferred the pending installation."""


if __name__ == '__main__':
    from updater import main
    sys.exit(main(apt_only=True))
