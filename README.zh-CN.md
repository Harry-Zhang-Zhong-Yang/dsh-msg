# dsh-msg

**[English](README.md) | 简体中文**

一个零依赖的轻量桥接 CLI，让你以**已登录用户身份**向本机 [DeepSeek Harness（DSH）](https://github.com/DeepSeek-AI) 桌面客户端的某个会话**投递、读取、删除消息**，通过 SSE 流**等待该会话的回复**，**监控所有会话的活动**，并在**任意会话产出回复时被唤醒**（回复即唤醒监督器）。

> 非官方的本机工具，详见[免责声明](#免责声明)。

## 它是什么

`dsh-msg.cjs` 是单个 Node.js 文件（无需 `npm install`）。它通过 DSH 桌面客户端的 **LAN mobile API**（`http://[::1]:<lanPort>`）以桌面用户自身身份通信，因此外部脚本、另一个 agent 会话或定时任务可以与**已有**会话交互，而不必另起一个丢失上下文的新会话。`monitor.cjs` 是配套脚本，订阅设备级事件流来观察所有会话；`watcher.cjs` 则是监督器，任一会话产出新回复就退出——用作"回复唤醒调用方"的触发器。

| 命令 | 用途 |
| --- | --- |
| `list` | 列出桌面客户端的会话 |
| `send` | 以用户身份向会话投递消息（`queue` 或 `steer`） |
| `read` | 读取/确认某会话（只回执，不返回正文——见[用法](#用法)） |
| `wait` | 阻塞等待目标会话本回合结束，然后输出回复正文 |
| `delete` | 通过宿主 web API 删除会话 |
| `find` | 按标题子串（大小写不敏感）查找会话（返回 id / 状态 / 标题） |
| `ask` | 按标题查找、投递消息、等待并返回回复——一步完成 |
| `relay` | 等待会话 A 的回复，转发给会话 B，再等待 B 的回复 |
| `watch` | 轮询会话；新回复命中关键词时，可选转发到目标会话 |
| `monitor` | 监控**所有**会话的 `session-activity` 事件（`node monitor.cjs`） |
| `watcher` | 任一会话出现新回复即退出，并打印标题与正文（`node watcher.cjs`） |

## 为什么需要

DSH 桌面会话彼此隔离：一个会话无法向另一个会话投递消息，外部脚本也没有文档化的方式向已有会话送消息。`dsh-msg` 填补的正是这个缺口——缺失的**会话间 / 脚本到会话的消息通道**：

- A（agent 或脚本）→ `send` → B（运行中的会话）→ `wait` → A 取回 B 的回复——一条可用的双向通道。
- 自动化任务可以把指令注入一个长期存在的会话，无需重建上下文。
- 运维人员可以在命令行里列出、清理并观察会话。

## 安装

无需安装步骤。要求：

- **Node.js >= 18**（用到 `crypto.hkdfSync` 与全局 `fetch`）。
- 一个正在运行、与下述协议兼容的 **DSH 桌面客户端**，且已登录为同一用户。
- 本仓库中的 `dsh-msg.cjs`、`monitor.cjs` 与 `watcher.cjs` 文件（或克隆本仓库）。

```bash
git clone https://github.com/harrary/dsh-msg.git
cd dsh-msg
node dsh-msg.cjs list
```

工具在运行时解析配置：从 `DSH_HOME`（默认 `~/.dsh`）读取 `relay.json` 得到 `lanPort` 和 `instanceId`。首次运行会在 `DSH_HOME` 下自签发设备凭据；本仓库不存储任何密钥。

### 作为 DSH 插件安装（bundle）

本仓库同时是一个 `dsh.bundle` 插件。安装后向 agent 暴露一个工具 `dsh_msg`，它封装了上述所有 CLI 命令——agent 无需 shell 即可列出会话、投递消息、读取、等待回复和删除会话。

```
dsh plugin add https://github.com/harrary/dsh-msg
```

需要兼容 `^0.3.0-rc.2` 的 DSH harness；CLI 本身仍可用普通 Node 独立运行，无需 `npm install`。工具契约见 [docs/DETAIL.md](docs/DETAIL.md)。

## 用法

`dsh-msg.cjs` 的命令，各一个示例：

```bash
# 1. 列出会话
node dsh-msg.cjs list
```

```bash
# 2. 以用户身份向会话投递消息（默认模式：steer）
node dsh-msg.cjs send --session <会话ID> --text "请继续这个任务" --mode steer
# 如需排队而非打断当前回合：
node dsh-msg.cjs send --session <会话ID> --text "本回合结束后执行" --mode queue
```

```bash
# 3. 读取/确认某会话（注意：只返回回执，不含正文）
node dsh-msg.cjs read --session <会话ID>
```

```bash
# 4. 等待会话回复并输出正文（默认超时 300000 毫秒）
node dsh-msg.cjs wait --session <会话ID> --timeout 300000
```

```bash
# 5. 通过宿主 web API 删除会话（默认 web 端口 50797）
node dsh-msg.cjs delete --session <会话ID> --web-port 50797
```

```bash
# 6. 监控所有会话的活动（配套脚本；每 60 秒刷新一次标题映射）
node monitor.cjs --interval 60
```

```bash
# 7. 任一会话出现回复即退出（回复即唤醒监督器；停滞阈值 40 分钟）
node watcher.cjs --interval 5 --stall 40
```

```bash
# 8. 按标题子串查找会话（无需复制会话 ID）
node dsh-msg.cjs find --title "Alpha"
```

```bash
# 9. 按标题提问：投递消息并一步返回回复
node dsh-msg.cjs ask --title "Alpha" --text "总结当前任务" --timeout 120000
```

```bash
# 10. 接力：向会话 A 提问，把 A 的回复转发进会话 B，再返回 B 的回复
node dsh-msg.cjs relay --from "Alpha" --to "Beta" --prompt "给出三个行动项" --timeout 120000
```

```bash
# 11. 监听：新回复命中关键词时转发到目标会话
node dsh-msg.cjs watch --keyword "ALERT" --target "Beta" --text "处理这个告警" --once --interval 5
```

> `wait` 是接收端：`send` 之后，在同一会话上执行 `wait --session <id>` 即可取回回复正文。

### 按标题寻址与组合动作

`find`、`ask`、`relay` 和 `watch` 都接受**会话 ID**或**标题子串**。`resolveSession` 先试 ID 精确匹配，再试标题精确匹配，最后是唯一子串匹配；子串有歧义时会报出候选列表让你缩小范围。`ask` 和 `relay` 内部调用 `send` + `wait`，并暴露 `waitTurnEnd` 的结构化结果（`ok`、`event`、`sessionId`、`reply`）——无需再单独执行 `wait`。`watch` 每个间隔轮询一次 `GET /api/mobile/v1/sessions`，以会话单调递增的 `seq` 作为水位检测真正新的 assistant 回复（宿主未提供 `seq` 时退回比较 `lastMessage.at`），支持 `--once`（首次命中即退出）和可选转发目标。

如果桌面客户端绑定在非默认地址，可用 `DSH_LAN_HOST`（默认 `::1`）和 `DSH_LAN_PORT`（默认取 `relay.json` 的 `lanPort`，否则 `18787`）覆盖。仓库内不嵌入任何凭据或路径。

## 工作原理

DSH 桌面的 LAN mobile API 使用 **协议 v2 端到端加密**。首次运行时，CLI 自签发一个与客户端 `instanceId` 绑定的设备凭据，由此派生每会话密钥，并把每个请求包进带签名的 AES-256-GCM 加密信封（`X-Dsh-Proto: 2` 另带时间戳、nonce 和签名字段）。响应在本地解封；SSE 回复流逐帧解密。凭据保存在 `DSH_HOME` 下，绝不进入本仓库。

`delete` 走另一条路径：它用本机宿主凭据签一个短期有效的 browser-session cookie，再调用桌面 web API。密钥派生、签名与 cookie 细节在此有意省略——需要实现细节请阅读 `dsh-msg.cjs`。

## 实时监控（Live monitor）

**用途。** `monitor.cjs` 让你在一个地方**实时看到所有 DSH 会话的活动**——当你同时跑多个 agent 或任务、想知道哪个会话刚刚发生变化时很实用。

**用法。**

```bash
node monitor.cjs --interval 60
```

`--interval <秒>` 控制标题映射的刷新频率（默认 60 秒）。该脚本独立运行：它内联了协议 v2 的辅助函数，不 `require` `dsh-msg.cjs`，也没有 `npm` 依赖。

**原理。** 监控器订阅**设备级** SSE 流 `GET /api/mobile/v1/events/stream`。任意会话发生变化时，该流会广播一帧 `session-activity`，但每帧只带 `sessionId` 和 `seq`——没有标题、也没有回合状态。为了让输出可读，脚本按 `--interval` 定时调用 `/api/mobile/v1/sessions` 构建并刷新 `sessionId → 标题` 映射，再为每个活动帧打印一行带标题的记录。

> 简写路径 `/events/stream` **不是**有效路由（404）。如果 DSH 升级后路由变了，运行 `node tools/probe-stream-routes.cjs`——它会对 11 个候选设备流路径逐一签名探测并打印状态码，据此找到新的路由并更新 `monitor.cjs`。

## 回复即唤醒监督器

**用途。** `watcher.cjs` 把"等回复"变成一个唤醒触发器。它不会像流那样一直打印活动，而是轮询 `GET /api/mobile/v1/sessions`（一次请求覆盖全部会话），一旦任一会话产出新的 assistant 回复——`lastMessage.at` 推进且 `role=assistant`，或 `lastTurn.status=completed`——就打印会话标题与回复正文，然后 `exit(0)`：后台任务退出本身就是唤醒调用方会话的信号（"回复即唤醒 lead"通道，秒级通知）。

**用法。**

```bash
node watcher.cjs --interval 5 --stall 40
```

- `--interval <秒>` —— 轮询间隔，默认 5 秒（最小 2 秒）。
- `--stall <分钟>` —— 停滞哨兵：某会话 `running` 持续超过 N 分钟时，打印其标题与最后一条消息并 `exit(0)` 唤醒调用方；默认 40 分钟。
- `--exclude id1,id2` —— 忽略这些会话 ID。
- `--quiet` —— 不打印周期性的"进行中"心跳行。

**与 `monitor.cjs` 的区别。** `monitor.cjs` 订阅设备级 SSE 流，**为每个活动帧打印一行**——它是持续运行的实时监控。`watcher.cjs` 轮询会话列表，**检测到回复（或停滞）立即退出**——它是为"回复到达时唤醒另一个会话"设计的监督器。两个脚本都独立运行：内联了协议 v2 辅助函数，不 `require` `dsh-msg.cjs`，也没有 `npm` 依赖。

## 故障排查

1. **SSE 流连接成功（200）但收不到任何事件。** event-stream 必须用原生 `http.request` 增量读取。`undici`/全局 `fetch` 会缓冲 `text/event-stream`，不逐块交付，连接关闭前什么都收不到。本工具因此使用 `http.request`。
2. **`wait` 始终等不到 `turn/end`。** 该事件只存在于**单会话流** `/api/mobile/v1/session/stream?sessionId=…` 上。**设备流**是 `GET /api/mobile/v1/events/stream`（简写 `/events/stream` 返回 **404**，不是有效路由）；它只发 `session-activity` 帧，且帧里只有 `sessionId` 和 `seq`，无法用来判断回合结束。由于帧里没有标题，需定期轮询 `/api/mobile/v1/sessions` 构建 `sessionId → 标题` 映射——`monitor.cjs` 里有可用实现。
3. **解密后的 SSE 帧校验失败。** SSE 帧的附加认证数据（AAD）使用的是**不含 query 的纯路径**：`v2|down|sse|/api/mobile/v1/session/stream|ts|nonce|seq`。把 `?sessionId=…` 拼进 AAD 路径会导致解密失败。设备流同理使用 `v2|down|sse|/api/mobile/v1/events/stream|ts|nonce|seq`。
4. **`read` 只返回回执、没有正文。** `/api/mobile/v1/session/read` 是携带 JSON body `{sessionId}` 的 `POST`，不是 GET query，且只确认读取。要拿到回复正文请用 `wait`（它在 `turn/end` 后从 `/api/mobile/v1/session/messages` 拉取消息）。
5. **端口 403 / 连接被拒。** 请用 IPv6 loopback `[::1]` 连接——`127.0.0.1:18787` 可能被其他进程占用并返回 403。端口来自 `relay.json` 的 `lanPort`；客户端若用了非默认 home，可用 `DSH_HOME` 覆盖。`delete` 的 web 端口默认 `50797`，可用 `--web-port` 覆盖。

## 版本兼容性

- 在 **DSH desktop 0.5.172+**、**协议 v2**（自签发设备凭据 + E2EE 信封）上测试通过。
- LAN mobile API 与 web API 都是**内部接口，不保证稳定性**——桌面客户端升级后可能变化。DSH 升级后命令可能失效，届时需更新 API 形态。先看错误输出（`ERROR: <status> <body>`）。其中设备事件流路由经 11 个候选路径实测，以本文档中的 `/api/mobile/v1/events/stream` 为准。
- **升级后路由变了？** 运行 `node tools/probe-stream-routes.cjs`（零依赖的版本兼容排障工具）。它会对 11 个候选设备流路径逐一签名探测并打印各自的状态码，据此找到有效路由并回填到 `monitor.cjs`。

## 测试

需要 Node ≥ 18，无需安装。

```
npm test
```

测试套件（`test/dsh-msg.test.cjs`）在 `127.0.0.1` 上对一个离线的协议级 mock（`test/mock-lan.cjs`：规范 HMAC 签名、AES-256-GCM 信封、SSE `turn/end` 帧）跑 CLI，使用临时 `DSH_HOME`，不碰真实凭据，也不需要运行中的 DSH 桌面端。

另外附带 `test/real-smoke.cjs`——对**真实**桌面端做只读冒烟检查（`node test/real-smoke.cjs`）：只跑 `doctor` + `list`，不动任何会话；LAN 端点未开时明确报错并以退出码 1 结束。

另附只读真机冒烟检查 `test/real-smoke.cjs`：对**运行中**的桌面端跑 `doctor` + `list`，不触碰任何会话；没有 LAN 端点在监听时以清晰提示退出（exit 1）。

## 路线图

探索中的方向（本版本尚未提供）：

- **批量任务下发**——把同一条指令发给一组会话，支持逐会话 fan-out、重试与并发控制，再用 `ask` 汇总所有回复。
- **消息格式扩展**——支持纯文本之外的更丰富内容（图片、文件、结构化卡片），并加入消息 ID / 回复线程，让一次 `send` 能与对应的 `wait` 结果精确关联。

> 已完成：**全会话监控**（`monitor.cjs`）、**回复即唤醒监督器**（`watcher.cjs`），以及按标题寻址的组合动作（`find` / `ask` / `relay` / `watch`）均已发布。

## 免责声明

本项目是一个**本地自有客户端的自动化桥接工具**，独立开发，**与 DeepSeek 或 DSH 项目无关联、未获其背书**。它只在你自己的机器上自动化一个由你控制的桌面客户端。内部 API 细节通过逆向得到，可能随时失效。使用风险自负。

## 许可证

MIT——见 [LICENSE](LICENSE)。
