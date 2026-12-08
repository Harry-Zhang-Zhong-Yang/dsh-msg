# dsh-msg

A tiny zero-dependency bridge CLI that lets you **send, read and delete messages on a local [DeepSeek Harness (DSH)](https://github.com/DeepSeek-AI) desktop session as the signed-in user**, and **wait for that session's reply** over a server-sent event (SSE) stream.

> Unofficial, local-machine tool. See [Disclaimer](#disclaimer).
> 中文文档见 [README.zh-CN.md](README.zh-CN.md).

## What it is

`dsh-msg.cjs` is a single Node.js file (no `npm install` needed). It talks to the DSH desktop client's **LAN mobile API** on `http://[::1]:<lanPort>` using the desktop user's own identity, so an external script, another agent session, or a scheduled job can interact with an **existing** conversation instead of starting a disconnected new one.

| Command | Purpose |
| --- | --- |
| `list` | List the desktop client's sessions |
| `send` | Post a message into a session as the user (`queue` or `steer`) |
| `read` | Acknowledge/read a session (returns an ack, not the message body — see [Usage](#usage)) |
| `wait` | Block until the target session's turn finishes, then print the reply text |
| `delete` | Delete a session through the host web API |

## Why

DSH desktop sessions are isolated from each other: one session cannot post into another, and external scripts have no documented way to deliver a message to an existing conversation. `dsh-msg` fills that gap — it is the missing **inter-session / script-to-session message channel**:

- A (agent or script) → `send` → B (running session) → `wait` → A reads B's reply — a working two-way relay.
- Automated jobs can inject instructions into a long-lived session without recreating context.
- Operators can list and clean up sessions from the shell.

## Install

No installation step. Requirements:

- **Node.js >= 18** (`crypto.hkdfSync` and global `fetch` are used).
- A running **DSH desktop client** compatible with the protocol below, signed in as the same user.
- The file `dsh-msg.cjs` from this repo (or a clone of it).

```bash
git clone https://github.com/Harry-Zhang-Zhong-Yang/dsh-msg.git
cd dsh-msg
node dsh-msg.cjs list
```

The tool resolves configuration at runtime: `DSH_HOME` (default `~/.dsh`) is used to read `relay.json` for `lanPort` and `instanceId`. First run self-issues a device credential under `DSH_HOME`; no secret is stored in this repository.

## Usage

Five commands, one example each:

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

> `wait` is the receive half: after `send`, run `wait --session <id>` in the same session to collect the reply text.

## How it works

The DSH desktop LAN mobile API uses **protocol v2 end-to-end encryption**. On first run the CLI self-issues a device credential tied to the client's `instanceId`, derives per-session keys from it, and wraps each request in a signed, AES-256-GCM encrypted envelope (`X-Dsh-Proto: 2` plus timestamp, nonce and signature headers). Responses are unwrapped locally; the SSE reply stream is decrypted frame by frame. The credential is kept under `DSH_HOME`, never in this repository.

`delete` uses a different path: it signs a short-lived browser-session cookie from the local host credentials and calls the desktop web API. Key derivation, signing and cookie details are intentionally omitted here — read `dsh-msg.cjs` if you need the implementation.

## Troubleshooting

1. **SSE stream connects (200) but yields zero events.** The event-stream must be consumed with native `http.request` and read incrementally. `undici`/global `fetch` buffers `text/event-stream` and does not deliver chunks, so nothing arrives until the connection closes. This tool uses `http.request` for that reason.
2. **`wait` never sees `turn/end`.** That event only exists on the **single-session** stream `/api/mobile/v1/session/stream?sessionId=…`. The device stream `/events/stream` only emits `session-activity` watermark frames — it cannot be used to detect a finished turn.
3. **Decrypted SSE frames fail authentication.** The additional authenticated data (AAD) for SSE frames uses the **path without the query string**: `v2|down|sse|/api/mobile/v1/session/stream|ts|nonce|seq`. Including `?sessionId=…` in the AAD path breaks decryption.
4. **`read` returns an ack with no message body.** `/api/mobile/v1/session/read` is a `POST` with a JSON body `{sessionId}`, not a `GET` query parameter, and it only acknowledges the read. To obtain the reply text, use `wait` (which pulls messages from `/api/mobile/v1/session/messages` after `turn/end`).
5. **Port 403 / connection refused.** Connect via IPv6 loopback `[::1]` — `127.0.0.1:18787` may be occupied by another process and return 403. The port comes from `relay.json` (`lanPort`); override the host environment with `DSH_HOME` if the client uses a non-default home. The `delete` web port defaults to `50797` and is overridable with `--web-port`.

## Version compatibility

- Tested on **DSH desktop 0.5.172+** using **protocol v2** (self-issued device credentials, E2EE envelope).
- The LAN mobile API and web API are **internal interfaces with no stability guarantee** — they may change between desktop releases. After a DSH upgrade, commands may fail until the API shape is updated. Check the error output (`ERROR: <status> <body>`) first.

## Roadmap

Ideas under exploration (not shipped in this release):

- **Full-session monitor** — watch activity across *all* sessions in real time, not just one. The device-level event stream is the natural source, but its path (`/events/stream`) currently returns 404 on tested builds; the correct endpoint is still being confirmed. A prototype exists locally but is deliberately excluded from this repo until the path is verified.
- **Batch task dispatch** — send the same instruction to a list of sessions with per-session fan-out, retry and concurrency controls, then collect all replies via `wait`.
- **Message format extensions** — richer content beyond plain text (images, files, structured cards), plus message-id / reply threading so a `send` can be correlated with its exact `wait` result.

## Disclaimer

This is a **local, self-owned-client automation bridge**, created independently and **not affiliated with or endorsed by DeepSeek or the DSH project**. It automates a desktop client you control, on your own machine. Internal API details are reverse-engineered and may break without notice. Use at your own risk.

## License

MIT — see [LICENSE](LICENSE).
