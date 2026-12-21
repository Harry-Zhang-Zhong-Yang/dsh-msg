# dsh-msg bridge

A DSH plugin that gives the agent one tool, `dsh_msg`. It wraps the standalone `dsh-msg` command-line tool: list, send, read, wait, find, ask, relay, watch and delete.

## What the agent can do

- `list` — list the desktop client's sessions.
- `send` — deliver a message into an existing session as the signed-in user, either interrupting the running turn (`steer`, default) or queueing behind it (`queue`).
- `read` — acknowledge a session. This only returns an ack, not the message body.
- `wait` — block until the target session's turn finishes, then return the reply text. This is the receive half of `send`.
- `delete` — delete a session through the host web API.
- `find` — resolve a session by id or case-insensitive title substring (`--title`); an ambiguous substring returns the candidate list.
- `ask` — resolve by title, deliver a message, then wait and return the reply in a single action (`--title`, `--text`, `--timeout`).
- `relay` — wait for session A's reply, forward it into session B, then wait for B's reply (`--from`, `--to`, `--prompt`, `--timeout`).
- `watch` — poll sessions once per interval; on a new assistant reply containing a keyword, optionally forward it to a target session (`--keyword`, `--once`, `--target`, `--text`, `--interval`, `--duration`).

`find`, `ask`, `relay` and `watch` all accept either a session id or a title substring. `ask` and `relay` call `send` + `wait` internally and return `waitTurnEnd`'s structured result (`ok`, `event`, `sessionId`, `reply`), so no separate `wait` call is needed. `watch` detects genuinely new replies via `lastMessage.at` and supports one-shot (`--once`) and forward modes.

## Requirements and limits

- Node.js >= 18, a running DSH desktop client on protocol v2, and a compatible DSH harness (`^0.3.0-rc.2`).
- The CLI reads `DSH_HOME` (default `~/.dsh`) at runtime; no credential is shipped with the bundle.
- The LAN mobile API is an internal interface with no stability guarantee. After a DSH upgrade, commands may fail until the API shape in `dsh-msg.cjs` is updated — see the repository README Troubleshooting section.
- `wait` can run for several minutes; the tool uses a 330 s process cap and a default 300 s wait timeout.
- `relay` performs two sequential waits; allow up to twice the `--timeout`. Non-one-shot `watch` runs until `--duration` (default 300 s) or the process cap.
- `DSH_LAN_HOST` and `DSH_LAN_PORT` override the LAN endpoint when the desktop binds somewhere other than the default (`::1`, `relay.json` `lanPort`).

This bundle is an unofficial, local-machine automation bridge and is not affiliated with DeepSeek or the DSH project.
