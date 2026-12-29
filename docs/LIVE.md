# Live data and console sessions

The browser uses a single WebSocket per signed-in tab. It subscribes to alerts and adds the topics needed by the current page. It stops watching the previous application on navigation, closes on sign-out and discards late fallback responses after the stream reconnects. The **Live** indicator means the session is connected. **Periodic** indicates HTTP fallback. **Offline** means the measurements may be stale.

## Authentication and transport

Connect to `wss://YOUR_PANEL_HOST:2083/api/live` with the existing browser session. Use the page's exact origin, including the port. Local insecure test mode uses HTTP and WS. The panel rejects bearer tokens and missing or foreign WebSocket origins. Session expiration, rotation, disabled accounts, IP rules and role changes are rechecked during the connection. The broker validates application ownership against its registry. Credentials never belong in a URL.

Send one complete subscription whenever the page changes. Topics are unique. Set `app_id` only with `logs` and use an application you own or administer.

```json
{"type":"subscribe","topics":["metrics","jobs","alerts"]}
```

Snapshot messages have `type: "snapshot"`, the authenticated `user_id`, Unix `sampled_at` seconds and the subscribed fields. A topic can have a message in `errors` even when part of its data is present. Rates require two samples. A missing counter, inactive container or changed network interface cannot produce a reliable zero.

| Topic | Contents and access |
| --- | --- |
| metrics | Administrators receive host data. Applications are restricted to the caller's visible resources, with up to 128 recent applications per snapshot and an explicit partial-data warning. |
| jobs | Most recent 100 visible jobs. Includes active deployment stages when available. No commands, environment variables, payloads or raw job errors. |
| alerts | Recent job events and monitor outages. Resource and update notices are included when the corresponding topic is subscribed. |
| logs | Bounded 32 KiB UTF-8 tail from the selected application. Treat it as private application data. |
| updates | Administrator-only channel, installed version, preference, check time and installer stage. |

The broker reads host CPU, memory, uptime, load and network counters from Linux, disk usage on the root filesystem and unit status from systemd. Service status describes the unit, not a synthetic transaction. Network RX and TX fields ending in `_bps` are **bytes per second**, summed over non-loopback interfaces, including virtual interfaces. Application CPU is a percentage of its quota. Memory and swap counters are bytes. PID counts include threads. Limit fields distinguish requested budgets from observed cgroup settings. Chart history covers the last five minutes collected while this view is open.

HTTP fallback uses the same session, ownership checks and snapshot schema. For example, request `GET /api/live/snapshot?topics=metrics,jobs,alerts` with same-origin credentials. Retries use exponential backoff and jitter.

## Flow control

The server accepts up to four concurrent sockets per account and 128 globally. It admits 12 connection or snapshot requests per account per ten seconds and at most 24 concurrent snapshot reads. Each socket accepts 12 incoming frames per ten seconds. A subscription replaces the previous one. The server samples at three-second intervals, skips missed ticks, shares short-lived reads and suppresses unchanged non-metric messages. It accepts up to 16 KiB per incoming frame and limits outgoing frames to 512 KiB. A blocked send times out after four seconds. Respond to the JSON heartbeat with `{"type":"pong"}`. The normal heartbeat interval is 15 seconds. The server closes inactive sessions after 45 seconds.

For console commands send `type` equal to `console`, a unique request `id`, `app_id`, a fresh session `csrf` value and the `command`. One command may run per socket. The v5 broker console restricts execution to the owned application, 25 seconds and 2 MiB. Response frames correlate the request ID with stdout, stderr, exit or error events. The HTTP console uses the same authorization and limits. A dropped connection never automatically replays a command. Inspect its effects before trying again.

## Nginx

The installer migrates the standard panel location. Review custom proxies separately. Use this map once in the HTTP context, retaining the existing TLS, real client IP, rate limits and trusted upstream configuration.

```nginx
map $http_upgrade $cg_connection { default upgrade; '' close; }
```

In the location proxying to the loopback panel include the following directives.

```nginx
proxy_http_version 1.1;
proxy_set_header Host $http_host;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $cg_connection;
proxy_set_header X-CGPanel-Client-IP $remote_addr;
proxy_set_header X-Forwarded-Proto https;
proxy_buffering off;
proxy_read_timeout 370s;
```

Keep origin and public port intact through each proxy. Disable caching of panel routes and enable WebSocket forwarding at any CDN. Check `sudo nginx -t` before a reload. The browser network inspector should show HTTP 101 on the socket. If it falls back, check the origin, forwarding rules and session cookie before changing any security control.
