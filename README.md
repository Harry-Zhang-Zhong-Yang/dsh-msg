# dsh-msg

**English | [简体中文](README.zh-CN.md)**

A tiny zero-dependency bridge CLI that lets you **send, read and delete messages on a local [DeepSeek Harness (DSH)](https://github.com/DeepSeek-AI) desktop session as the signed-in user**, **wait for that session's reply** over a server-sent event (SSE) stream, **monitor activity across all sessions**, and **wake up when any session replies** (reply-triggered supervisor).

> Unofficial, local-machine tool. See [Disclaimer](#disclaimer).

## What it is

`dsh-msg.cjs` is a single Node.js file (no `npm install` needed). It talks to the DSH desktop client's **LAN mobile API** on `http://[::1]:<lanPort>` using the desktop user's own identity, so an external script, another agent session, or a scheduled job can interact with an **existing** conversation instead of starting a disconnected new one. `monitor.cjs` is a companion script that subscribes to the device event stream to watch every session; `watcher.cjs` is a supervisor that exits as soon as any session produces a new reply — useful as a "reply wakes the caller" trigger.

| Command | Purpose |
| --- | --- |
| `list` | List the desktop client's sessions |
| `send` | Post a message into a session as the user (`queue` or `steer`) |
| `read` | Acknowledge/read a session (returns an ack, not the message body — see [Usage](#usage)) |
| `wait` | Block until the target session's turn finishes, then print the reply text |
| `delete` | Delete a session through the host web API |
| `find` | Find sessions by a case-insensitive title substring (returns id / status / title) |
| `ask` | Find by title, send a message, then wait and return the reply — one step |
| `relay` | Wait for session A's reply, forward it to session B, then wait for B's reply |
| `watch` | Poll sessions; when a new assistant reply contains a keyword, optionally forward it to a target session |
| `monitor` | Watch `session-activity` events across **all** sessions (`node monitor.cjs`) |
| `watcher` | Exit on a new reply in **any** session, printing its title and text (`node watcher.cjs`) |

## Why

DSH desktop sessions are isolated from each other: one session cannot post into another, and external scripts have no documented way to deliver a message to an existing conversation. `dsh-msg` fills that gap — it is the missing **inter-session / script-to-session message channel**:

- A (agent or script) → `send` → B (running session) → `wait` → A reads B's reply — a working two-way relay.
- Automated jobs can inject instructions into a long-lived session without recreating context.
- Operators can list, clean up and observe sessions from the shell.

## Install

No installation step. Requirements:

- **Node.js >= 18** (`crypto.hkdfSync` and global `fetch` are used).
- A running **DSH desktop client** compatible with the protocol below, signed in as the same user.
- The files `dsh-msg.cjs`, `monitor.cjs` and `watcher.cjs` from this repo (or a clone of it).

```bash
git clone https://github.com/harrary/dsh-msg.git
cd dsh-msg
node dsh-msg.cjs list
```

The tool resolves configuration at runtime: `DSH_HOME` (default `~/.dsh`) is used to read `relay.json` for `lanPort` and `instanceId`. First run self-issues a device credential under `DSH_HOME`; no secret is stored in this repository.

### Install as a DSH plugin (bundle)

This repo is also a `dsh.bundle` plugin. Installing it exposes one agent tool, `dsh_msg`, which wraps every CLI command below — the agent can list sessions, send, read, wait for a reply and delete sessions without shell access.

```
dsh plugin add https://github.com/harrary/dsh-msg
```

Requires a DSH harness compatible with `^0.3.0-rc.2`; the CLI itself still runs standalone with plain Node and needs no `npm install`. See [docs/DETAIL.md](docs/DETAIL.md) for the tool contract.

## Usage

Commands on `dsh-msg.cjs`, one example each:

```bash
# 1. List sessions
node dsh-msg.cjs list
```

```bash
# 2. Send a message into a session as the user (default mode: steer)
node dsh-msg.cjs send --session <sessionId> --text "Please continue the task" --mode steer
# Queue instead of interrupting a running turn:
node dsh-msg.cjs send --session <sessionId> --text "Run after the current turn" --mode queue
```

```bash
# 3. Read / acknowledge a session (note: only an ack comes back, not the body)
node dsh-msg.cjs read --session <sessionId>
```

```bash
# 4. Wait for the session's reply and print its text (default timeout 300000 ms)
node dsh-msg.cjs wait --session <sessionId> --timeout 300000
```

```bash
# 5. Delete a session via the host web API (default web port 50797)
node dsh-msg.cjs delete --session <sessionId> --web-port 50797
```

```bash
# 6. Monitor all sessions' activity (companion script; refresh title map every 60 s)
node monitor.cjs --interval 60
```

```bash
# 7. Exit when any session replies (reply-triggered supervisor; stall threshold 40 min)
node watcher.cjs --interval 5 --stall 40
```

```bash
# 8. Find a session by title substring (no need to copy a session id)
node dsh-msg.cjs find --title "Alpha"
```

```bash
# 9. Ask by title: send a message and return the reply in one step
node dsh-msg.cjs ask --title "Alpha" --text "Summarize the current task" --timeout 120000
```

```bash
# 10. Relay: prompt session A, then forward A's reply into session B and return B's reply
node dsh-msg.cjs relay --from "Alpha" --to "Beta" --prompt "Give me the three action items" --timeout 120000
```

```bash
# 11. Watch: on a new assistant reply containing a keyword, forward it to a target session
node dsh-msg.cjs watch --keyword "ALERT" --target "Beta" --text "Handle this alert" --once --interval 5
```

> `wait` is the receive half: after `send`, run `wait --session <id>` in the same session to collect the reply text.

### Title-based addressing and combined actions

`find`, `ask`, `relay` and `watch` all accept either a **session id** or a **title substring**. `resolveSession` first tries an exact id, then an exact title, then a unique substring match; an ambiguous substring fails with the candidate list so you can narrow it. `ask` and `relay` call `send` + `wait` internally and expose `waitTurnEnd`'s structured result (`ok`, `event`, `sessionId`, `reply`) — no separate `wait` invocation needed. `watch` uses one `GET /api/mobile/v1/sessions` poll per interval, tracks each session's monotonic `seq` watermark (falling back to `lastMessage.at` when the host exposes no `seq`) to detect genuinely new assistant replies, and supports `--once` (exit on first hit) plus an optional forward target.

Override the LAN endpoint if the desktop binds somewhere other than the default: `DSH_LAN_HOST` (default `::1`) and `DSH_LAN_PORT` (default `relay.json` `lanPort`, else `18787`). No credential or path is embedded.

## Testing

The repository ships an offline test suite that needs no real DSH client:

```bash
npm test
```

- `test/mock-lan.cjs` — a protocol-v2-accurate mock LAN server (device credential check, E2EE envelopes, single-session SSE with `turn/end`).
- `test/dsh-msg.test.cjs` — `node:test` end-to-end cases: session list/resolve, `send` + `wait`, `relay`, and `watch` seq-watermark forwarding.
- `test/real-smoke.cjs` — optional read-only smoke check against a **live** desktop (`node test/real-smoke.cjs`): runs `doctor` + `list`, touches no session, exits 1 with a clear message when no LAN endpoint is up.

## How it works

The DSH desktop LAN mobile API uses **protocol v2 end-to-end encryption**. On first run the CLI self-issues a device credential tied to the client's `instanceId`, derives per-session keys from it, and wraps each request in a signed, AES-256-GCM encrypted envelope (`X-Dsh-Proto: 2` plus timestamp, nonce and signature headers). Responses are unwrapped locally; the SSE reply stream is decrypted frame by frame. The credential is kept under `DSH_HOME`, never in this repository.

`delete` uses a different path: it signs a short-lived browser-session cookie from the local host credentials and calls the desktop web API. Key derivation, signing and cookie details are intentionally omitted here — read `dsh-msg.cjs` if you need the implementation.

## Live monitor

**Purpose.** `monitor.cjs` gives you a real-time view of activity in **all** DSH sessions at once — useful when you run several agents or jobs and want one place that shows which session just changed.

**Usage.**

```bash
node monitor.cjs --interval 60
```

`--interval <sec>` controls how often the title map is refreshed (default 60 s). The script is standalone: it inlines the protocol v2 helpers, so it has no `require` on `dsh-msg.cjs` and no `npm` dependencies.

**How it works.** The monitor subscribes to the **device-level** SSE stream `GET /api/mobile/v1/events/stream`. That stream broadcasts a `session-activity` frame whenever any session changes, but each frame carries only `sessionId` and `seq` — no title and no turn state. To make the output readable, the script calls `/api/mobile/v1/sessions` on a timer (`--interval`) to build and refresh a `sessionId → title` map, then prints one line per activity frame with the resolved title.

> The short form `/events/stream` is **not** a valid route (404). If a DSH upgrade moves the route, run `node tools/probe-stream-routes.cjs` — it signs and probes all 11 candidate device-stream paths and prints their status codes so you can find the new one and update `monitor.cjs`.

## Reply-triggered supervisor

**Purpose.** `watcher.cjs` turns "wait for a reply" into a wake-up trigger. Instead of streaming activity forever, it polls `GET /api/mobile/v1/sessions` (one request covers every session) and exits as soon as any session produces a new assistant reply — `lastMessage.at` advances with `role=assistant`, or `lastTurn.status=completed`. It prints the session title and reply text, then `exit(0)`: a background job terminating is the signal that wakes the caller session (a "reply wakes the lead" channel, second-level notification).

**Usage.**

```bash
node watcher.cjs --interval 5 --stall 40
```

- `--interval <sec>` — poll interval, default 5 s (minimum 2 s).
- `--stall <min>` — stall sentinel: if a session stays `running` for more than N minutes, print its title and last message and `exit(0)` to wake the caller; default 40 min.
- `--exclude id1,id2` — ignore these session IDs.
- `--quiet` — suppress the periodic "in progress" heartbeat lines.

**Difference from `monitor.cjs`.** `monitor.cjs` subscribes to the device-level SSE stream and **prints a line for every activity frame** — a live monitor that keeps running. `watcher.cjs` polls the session list, **detects replies (or stalls) and exits immediately** — a supervisor designed to wake another session when a reply arrives. Both scripts are standalone: protocol v2 helpers are inlined, no `require` on `dsh-msg.cjs`, no `npm` dependencies.

## Troubleshooting

1. **SSE stream connects (200) but yields zero events.** The event-stream must be consumed with native `http.request` and read incrementally. `undici`/global `fetch` buffers `text/event-stream` and does not deliver chunks, so nothing arrives until the connection closes. This tool uses `http.request` for that reason.
2. **`wait` never sees `turn/end`.** That event only exists on the **single-session** stream `/api/mobile/v1/session/stream?sessionId=…`. The **device** stream is `GET /api/mobile/v1/events/stream` (the short form `/events/stream` returns **404** — it is not a valid route); it only emits `session-activity` frames, which carry just `sessionId` and `seq`, and cannot be used to detect a finished turn. Because those frames have no title, poll `/api/mobile/v1/sessions` periodically to build a `sessionId → title` map — see `monitor.cjs` for a working implementation.
3. **Decrypted SSE frames fail authentication.** The additional authenticated data (AAD) for SSE frames uses the **path without the query string**: `v2|down|sse|/api/mobile/v1/session/stream|ts|nonce|seq`. Including `?sessionId=…` in the AAD path breaks decryption. The device stream uses the analogous `v2|down|sse|/api/mobile/v1/events/stream|ts|nonce|seq`.
4. **`read` returns an ack with no message body.** `/api/mobile/v1/session/read` is a `POST` with a JSON body `{sessionId}`, not a `GET` query parameter, and it only acknowledges the read. To obtain the reply text, use `wait` (which pulls messages from `/api/mobile/v1/session/messages` after `turn/end`).
5. **Port 403 / connection refused.** Connect via IPv6 loopback `[::1]` — `127.0.0.1:18787` may be occupied by another process and return 403. The port comes from `relay.json` (`lanPort`); override the host environment with `DSH_HOME` if the client uses a non-default home. The `delete` web port defaults to `50797` and is overridable with `--web-port`.

## Version compatibility

- Tested on **DSH desktop 0.5.172+** using **protocol v2** (self-issued device credentials, E2EE envelope).
- The LAN mobile API and web API are **internal interfaces with no stability guarantee** — they may change between desktop releases. After a DSH upgrade, commands may fail until the API shape is updated. Check the error output (`ERROR: <status> <body>`) first. The device event stream route in particular was verified against 11 candidate paths; use `/api/mobile/v1/events/stream` as documented here.
- **Route moved after an upgrade?** Run `node tools/probe-stream-routes.cjs` (zero-dependency, version-compatibility tool). It signs a probe for each of 11 candidate device-stream paths and prints each HTTP status, so the valid route can be spotted and plugged back into `monitor.cjs`.

## Testing

Requires Node >= 18; no install needed.

```
npm test
```

The suite (`test/dsh-msg.test.cjs`) runs the CLI against an offline protocol-accurate mock (`test/mock-lan.cjs`: canonical HMAC signature, AES-256-GCM envelopes, SSE `turn/end` frames) on `127.0.0.1` with a throwaway `DSH_HOME` — real credentials and a running DSH desktop are not touched.

## Roadmap

Ideas under exploration (not shipped in this release):

- **Batch task dispatch** — send the same instruction to a list of sessions with per-session fan-out, retry and concurrency controls, then collect all replies via `ask`.
- **Message format extensions** — richer content beyond plain text (images, files, structured cards), plus message-id / reply threading so a `send` can be correlated with its exact `wait` result.

> Done: **full-session monitor** (`monitor.cjs`), **reply-triggered supervisor** (`watcher.cjs`), and the title-addressed combined actions (`find` / `ask` / `relay` / `watch`) are now shipped.

## Disclaimer

This is a **local, self-owned-client automation bridge**, created independently and **not affiliated with or endorsed by DeepSeek or the DSH project**. It automates a desktop client you control, on your own machine. Internal API details are reverse-engineered and may break without notice. Use at your own risk.

## License

MIT — see [LICENSE](LICENSE).
