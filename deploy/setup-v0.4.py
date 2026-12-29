#!/usr/bin/env python3
import json, pathlib, re, shutil, subprocess, sys
root=pathlib.Path(sys.argv[1]).resolve()
subprocess.run(['python3',str(root/'deploy/harden-sftp.py')],check=True)
lib=pathlib.Path('/usr/local/lib/cgpanel');lib.mkdir(parents=True,exist_ok=True)
shutil.copytree(root/'deploy/php-runtime',lib/'php-runtime',dirs_exist_ok=True)
# The archive updater runs with umask 077. Permit rootless Podman to traverse
# the tools directory and read only these public, packaged PHP build inputs.
lib.chmod((lib.stat().st_mode & 0o7777) | 0o011)
(lib/'php-runtime').chmod(0o755)
for public_input in ('Containerfile','nginx.conf','php-fpm.conf','php.ini','headers.conf','start.sh'):
    (lib/'php-runtime'/public_input).chmod(0o644)
shutil.copy2(root/'deploy/updater.py',lib/'updater.py')
for tool in ['apt-updater.py','package_manager.py']:
    shutil.copy2(root/'deploy'/tool,lib/tool);(lib/tool).chmod(0o700)
shutil.copy2(root/'deploy/account-purge.py',lib/'account-purge.py')
(lib/'account-purge.py').chmod(0o700)
(lib/'updater.py').chmod(0o700)
config=pathlib.Path('/etc/cgpanel/updates.json')
if not config.exists():config.write_text(json.dumps({'enabled':True}));config.chmod(0o600)
state=pathlib.Path('/var/lib/cgpanel-updates');state.mkdir(mode=0o700,exist_ok=True)
pathlib.Path('/etc/nginx/cgpanel-ide').mkdir(exist_ok=True)
pathlib.Path('/etc/nginx/conf.d/03-cgpanel-ide.conf').write_text('include /etc/nginx/cgpanel-ide/*.conf;\n')
firewall=pathlib.Path('/etc/cgpanel/firewall.nft')
text=firewall.read_text()
if 'ide_ports' not in text:
    text=text.replace(' chain input {',' set ide_ports { type inet_service; }\n chain input {').replace('  tcp dport 22 accept','  tcp dport @ide_ports ct state new limit rate 50/second burst 100 packets accept\n  tcp dport 22 accept')
    firewall.write_text(text)
    subprocess.run(['nft','add','set','inet','cgpanel','ide_ports','{','type','inet_service',';','}'],check=True)
    subprocess.run(['nft','add','rule','inet','cgpanel','input','tcp','dport','@ide_ports','ct','state','new','limit','rate','50/second','burst','100','packets','accept'],check=True)
for unit,mode in [('cgpanel-update-check','--check'),('cgpanel-update','--apply'),('cgpanel-auto-update','--auto')]:
    # systemd rejects RestartForceExitStatus on oneshot services. The scheduled
    # updater runs in the foreground, so track its process and cap its runtime.
    service_type = 'exec' if mode == '--auto' else 'oneshot'
    limits = 'StartLimitIntervalSec=1h\nStartLimitBurst=3\n' if mode == '--auto' else ''
    retry = 'RuntimeMaxSec=2h\nRestartForceExitStatus=75\nRestartSec=15min\n' if mode == '--auto' else ''
    pathlib.Path('/etc/systemd/system/'+unit+'.service').write_text(f'''[Unit]
Description=CGPanel stable release updater ({mode})
After=network-online.target
Wants=network-online.target
{limits}[Service]
Type={service_type}
ExecStart=/usr/bin/python3 /usr/local/lib/cgpanel/updater.py {mode}
TimeoutStartSec=2h
TimeoutStopSec=10min
{retry}UMask=0077
''')
pathlib.Path('/etc/systemd/system/cgpanel-auto-update.timer').write_text('''[Unit]
Description=Check for stable CGPanel updates every six hours
[Timer]
OnCalendar=*-*-* 00,06,12,18:00:00 UTC
RandomizedDelaySec=15min
Persistent=true
[Install]
WantedBy=timers.target
''')
subprocess.run(['nginx','-t'],check=True)
subprocess.run(['systemctl','daemon-reload'],check=True)
subprocess.run(['systemctl','enable','--now','cgpanel-auto-update.timer'],check=True)
subprocess.run(['systemctl','reload','nginx'],check=True)
subprocess.run(['python3',str(root/'deploy/setup-v0.5.py'),str(root)],check=True)
