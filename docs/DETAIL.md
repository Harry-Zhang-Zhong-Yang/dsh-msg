# dsh-msg bridge

A DSH host bundle that exposes the standalone `dsh-msg` CLI as one agent tool, `dsh_msg`.

## What the agent can do

- `list` — list the desktop client's sessions.
- `send` — deliver a message into an existing session as the signed-in user, either interrupting the running turn (`steer`, default) or queueing behind it (`queue`).
- `read` — acknowledge a session. This only returns an ack, not the message body.
- `wait` — block until the target session's turn finishes, then return the reply text. This is the receive half of `send`.
- `delete` — delete a session through the host web API.

## Requirements and limits

- Node.js >= 18, a running DSH desktop client on protocol v2, and a compatible DSH harness (`^0.3.0-rc.2`).
- The CLI reads `DSH_HOME` (default `~/.dsh`) at runtime; no credential is shipped with the bundle.
- The LAN mobile API is an internal interface with no stability guarantee. After a DSH upgrade, commands may fail until the API shape in `dsh-msg.cjs` is updated — see the repository README Troubleshooting section.
- `wait` can run for several minutes; the tool uses a 330 s process cap and a default 300 s wait timeout.

This bundle is an unofficial, local-machine automation bridge and is not affiliated with DeepSeek or the DSH project.
