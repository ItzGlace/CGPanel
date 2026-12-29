#!/usr/bin/env python3
"""Package Ubuntu 24.04 x86_64 release binaries and root-owned deployment tools."""
import hashlib, json, os, pathlib, re, shutil, sys, tarfile, tempfile
root=pathlib.Path(__file__).resolve().parents[1]
version=re.search(r'^version = "([^"]+)"',(root/'Cargo.toml').read_text(),re.M)[1]
target=pathlib.Path(os.environ.get('CARGO_TARGET_DIR',root/'target'))/'release'
output=pathlib.Path(sys.argv[1] if len(sys.argv)>1 else root/'dist');output.mkdir(parents=True,exist_ok=True)
with tempfile.TemporaryDirectory() as temp:
    stage=pathlib.Path(temp);(stage/'bin').mkdir();(stage/'deploy').mkdir()
    for name in ('cgpanel','cgpanel-agent','cgpanel-workspace','cgpanel-egress','cgpanel-acme-hook'):shutil.copy2(target/name,stage/'bin'/name)
    for name in ('install-certbot.py','certbot-wheels.json','install-rclone.py','apt-updater.py','account-purge.py','package_manager.py','database-query.py','updater.py','apply-release.py','setup-v0.4.py','setup-v0.5.py','workspace-volume.py','harden-sftp.py','setup-mail.py','mail-config.py','adopt-sftp.py','reload-nginx'):shutil.copy2(root/'deploy'/name,stage/'deploy'/name)
    shutil.copy2(root/'deploy/panel_proxy.py',stage/'deploy/panel_proxy.py')
    rclone_archive=root/'target/downloads/rclone-v1.75.1-linux-amd64.zip'
    if rclone_archive.is_file():
        assert hashlib.sha256(rclone_archive.read_bytes()).hexdigest()=='982b5aa772841168f8e380f139e9e787b2a105403e32b94da8676a0e1c0a13ab','Pinned rclone archive checksum mismatch'
        (stage/'tools').mkdir();shutil.copy2(rclone_archive,stage/'tools'/rclone_archive.name)
    certbot=json.loads((root/'deploy/certbot-wheels.json').read_text())
    certbot_archive=root/'target/downloads'/certbot['archive']
    if certbot_archive.is_file():
        assert hashlib.sha256(certbot_archive.read_bytes()).hexdigest()==certbot['sha256'],'Pinned Certbot bundle checksum mismatch'
        (stage/'tools').mkdir(exist_ok=True);shutil.copy2(certbot_archive,stage/'tools'/certbot_archive.name)
    shutil.copytree(root/'deploy/php-runtime',stage/'deploy/php-runtime')
    shutil.copytree(root/'deploy/waf',stage/'deploy/waf')
    (stage/'manifest.json').write_text(json.dumps({'version':version,'platform':'ubuntu-24.04-x86_64'}))
    archive=output/f'CGPanel-v{version}-linux-x86_64.tar.gz'
    with tarfile.open(archive,'w:gz') as tar:
        for path in sorted(stage.rglob('*')):
            if path.is_file():tar.add(path,arcname=path.relative_to(stage).as_posix())
    (output/'SHA256SUMS').write_text(hashlib.sha256(archive.read_bytes()).hexdigest()+'  '+archive.name+'\n')
print(archive)
