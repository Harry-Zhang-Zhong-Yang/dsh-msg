# dsh-msg

一个零依赖的轻量桥接 CLI，让你以**已登录用户身份**向本机 [DeepSeek Harness（DSH）](https://github.com/DeepSeek-AI) 桌面客户端的某个会话**投递、读取、删除消息**，并通过 SSE 流**等待该会话的回复**。

> 非官方的本机工具，详见[免责声明](#免责声明)。
> English 文档见 [README.md](README.md)。

## 它是什么

`dsh-msg.cjs` 是单个 Node.js 文件（无需 `npm install`）。它通过 DSH 桌面客户端的 **LAN mobile API**（`http://[::1]:<lanPort>`）以桌面用户自身身份通信，因此外部脚本、另一个 agent 会话或定时任务可以与**已有**会话交互，而不必另起一个丢失上下文的新会话。

| 命令 | 用途 |
| --- | --- |
| `list` | 列出桌面客户端的会话 |
| `send` | 以用户身份向会话投递消息（`queue` 或 `steer`） |
| `read` | 读取/确认某会话（只回执，不返回正文——见[用法](#用法)） |
| `wait` | 阻塞等待目标会话本回合结束，然后输出回复正文 |
| `delete` | 通过宿主 web API 删除会话 |

## 为什么需要

DSH 桌面会话彼此隔离：一个会话无法向另一个会话投递消息，外部脚本也没有文档化的方式向已有会话送消息。`dsh-msg` 填补的正是这个缺口——缺失的**会话间 / 脚本到会话的消息通道**：

- A（agent 或脚本）→ `send` → B（运行中的会话）→ `wait` → A 取回 B 的回复——一条可用的双向通道。
- 自动化任务可以把指令注入一个长期存在的会话，无需重建上下文。
- 运维人员可以在命令行里列出并清理会话。

## 安装

无需安装步骤。要求：

- **Node.js >= 18**（用到 `crypto.hkdfSync` 与全局 `fetch`）。
- 一个正在运行、与下述协议兼容的 **DSH 桌面客户端**，且已登录为同一用户。
- 本仓库中的 `dsh-msg.cjs` 文件（或克隆本仓库）。

```bash
git clone https://github.com/Harry-Zhang-Zhong-Yang/dsh-msg.git
cd dsh-msg
node dsh-msg.cjs list
```

工具在运行时解析配置：从 `DSH_HOME`（默认 `~/.dsh`）读取 `relay.json` 得到 `lanPort` 和 `instanceId`。首次运行会在 `DSH_HOME` 下自签发设备凭据；本仓库不存储任何密钥。

## 用法

五条命令，各一个示例：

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

> `wait` 是接收端：`send` 之后，在同一会话上执行 `wait --session <id>` 即可取回回复正文。

## 工作原理

DSH 桌面的 LAN mobile API 使用 **协议 v2 端到端加密**。首次运行时，CLI 自签发一个与客户端 `instanceId` 绑定的设备凭据，由此派生每会话密钥，并把每个请求包进带签名的 AES-256-GCM 加密信封（`X-Dsh-Proto: 2` 另带时间戳、nonce 和签名字段）。响应在本地解封；SSE 回复流逐帧解密。凭据保存在 `DSH_HOME` 下，绝不进入本仓库。

`delete` 走另一条路径：它用本机宿主凭据签一个短期有效的 browser-session cookie，再调用桌面 web API。密钥派生、签名与 cookie 细节在此有意省略——需要实现细节请阅读 `dsh-msg.cjs`。

## 故障排查

1. **SSE 流连接成功（200）但收不到任何事件。** event-stream 必须用原生 `http.request` 增量读取。`undici`/全局 `fetch` 会缓冲 `text/event-stream`，不逐块交付，连接关闭前什么都收不到。本工具因此使用 `http.request`。
2. **`wait` 始终等不到 `turn/end`。** 该事件只存在于**单会话流** `/api/mobile/v1/session/stream?sessionId=…` 上；设备流 `/events/stream` 只发 `session-activity` 水位帧，无法用来判断回合结束。
3. **解密后的 SSE 帧校验失败。** SSE 帧的附加认证数据（AAD）使用的是**不含 query 的纯路径**：`v2|down|sse|/api/mobile/v1/session/stream|ts|nonce|seq`。把 `?sessionId=…` 拼进 AAD 路径会导致解密失败。
4. **`read` 只返回回执、没有正文。** `/api/mobile/v1/session/read` 是携带 JSON body `{sessionId}` 的 `POST`，不是 GET query，且只确认读取。要拿到回复正文请用 `wait`（它在 `turn/end` 后从 `/api/mobile/v1/session/messages` 拉取消息）。
5. **端口 403 / 连接被拒。** 请用 IPv6 loopback `[::1]` 连接——`127.0.0.1:18787` 可能被其他进程占用并返回 403。端口来自 `relay.json` 的 `lanPort`；客户端若用了非默认 home，可用 `DSH_HOME` 覆盖。`delete` 的 web 端口默认 `50797`，可用 `--web-port` 覆盖。

## 版本兼容性

- 在 **DSH desktop 0.5.172+**、**协议 v2**（自签发设备凭据 + E2EE 信封）上测试通过。
- LAN mobile API 与 web API 都是**内部接口，不保证稳定性**——桌面客户端升级后可能变化。DSH 升级后命令可能失效，届时需更新 API 形态。先看错误输出（`ERROR: <status> <body>`）。

## 路线图

探索中的方向（本版本尚未提供）：

- **全会话监控**——实时观察*所有*会话的活动，而不只是单个。设备级事件流是天然数据源，但经测试的构建上 `/events/stream` 目前返回 404，正确端点仍在确认中。本地已有雏形，但在路径核实前有意不纳入本仓库。
- **批量任务下发**——把同一条指令发给一组会话，支持逐会话 fan-out、重试与并发控制，再用 `wait` 汇总所有回复。
- **消息格式扩展**——支持纯文本之外的更丰富内容（图片、文件、结构化卡片），并加入消息 ID / 回复线程，让一次 `send` 能与对应的 `wait` 结果精确关联。

## 免责声明

本项目是一个**本地自有客户端的自动化桥接工具**，独立开发，**与 DeepSeek 或 DSH 项目无关联、未获其背书**。它只在你自己的机器上自动化一个由你控制的桌面客户端。内部 API 细节通过逆向得到，可能随时失效。使用风险自负。

## 许可证

MIT——见 [LICENSE](LICENSE)。
