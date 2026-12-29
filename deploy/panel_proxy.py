#!/usr/bin/env python3
"""Migrate the managed panel proxy without replacing certificates or other sites."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


LIVE = """  proxy_http_version 1.1;
  proxy_set_header Host $http_host;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $cg_connection;
  proxy_buffering off;"""


def migrate(text):
    # This is the single, non-nested panel location generated since v0.1.
    # Never rewrite an arbitrary proxy, a second server or a custom Upgrade rule.
    locations = list(re.finditer(
        r'^[ \t]*location\s+/\s*\{[^{}]*?^\s*proxy_pass\s+http://127\.0\.0\.1:2082;[^{}]*\}',
        text, re.M))
    if len(locations) == 1:
        location = locations[0]
        body = location[0]
        if LIVE in body:
            return text
        host = r'^[ \t]*proxy_set_header\s+Host\s+\$host;'
        custom = r'\b(?:proxy_http_version|proxy_buffering|proxy_set_header\s+(?:Upgrade|Connection))\b'
        if (len(re.findall(host, body, re.M)) == 1
                and len(re.findall(r'\bproxy_set_header\s+Host\b', body, re.I)) == 1
                and not re.search(custom, body, re.I)
                and 'proxy_set_header X-CGPanel-Client-IP $remote_addr;' in body
                and 'proxy_set_header X-Forwarded-Proto https;' in body):
            updated = re.sub(host, LIVE, body, count=1, flags=re.M)
            return text[:location.start()] + updated + text[location.end():]
    print('Custom panel proxy left unchanged. Check WebSocket forwarding for '
          '/api/live and console buffering as described in docs/LIVE.md.', file=sys.stderr)
    return text


def reload_nginx():
    subprocess.run(['nginx', '-t'], check=True, timeout=30)
    subprocess.run(['systemctl', 'reload', 'nginx'], check=True, timeout=60)


def configure(path):
    if path.is_symlink() or not path.is_file():
        print('No regular managed panel proxy found. See docs/LIVE.md for '
              'custom Nginx configuration.', file=sys.stderr)
        reload_nginx()
        return
    original = path.read_bytes()
    updated = migrate(original.decode()).encode()
    if original == updated:
        reload_nginx()
        return
    # Keep the original inode until both validation and reload succeed. Neither
    # staging file matches Nginx's *.conf include. Rollback needs no extra space.
    with tempfile.TemporaryDirectory(dir=path.parent) as folder:
        previous = Path(folder) / 'previous'
        candidate = Path(folder) / 'candidate'
        os.link(path, previous)
        candidate.write_bytes(updated)
        stat = previous.stat()
        if hasattr(os, 'chown'):
            os.chown(candidate, stat.st_uid, stat.st_gid)
        shutil.copystat(previous, candidate)
        if not path.samefile(previous) or previous.read_bytes() != original:
            raise RuntimeError('Panel proxy changed during setup. Retry after configuration finishes.')
        candidate.replace(path)
        try:
            reload_nginx()
        except BaseException:
            previous.replace(path)
            reload_nginx()
            raise


if __name__ == '__main__':
    configure(Path('/etc/nginx/conf.d/01-cgpanel.conf'))
