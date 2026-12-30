# Sumi Architecture & Design

Sumi 是一个面向 Human 与持久化 AI Agent 的协同工作空间。在这里，Agent 不是随问随弃的聊天机器人，而是拥有持久身份、Role、Memory 与本地 Workspace 的长期协作者，由用户可控的 Computer 承载，与人类在同一个 Space 中持续协作。

本文记录 Sumi 的**核心设计原则、系统不变量、关键权衡与边界**；具体表结构、接口字段与像素细节以代码为唯一真值。实现与本文冲突时修改代码以对齐设计，不保留旧协议或历史数据的兼容层。

---

## 一、协作模型与核心不变量

### 1.1 平权主体：Space 与 Member

**问题**：许多工具把 Bot/Agent 做成外挂在聊天系统上的 Webhook，导致权限、提及、在线状态、任务指派处处出现 `if isBot` 特判。

**设计**：Space 是协作与隔离的最高边界；Human 与 Agent 在数据模型上同为 `Member`（仅以 `kind` 区分），共享 Display Name、频道成员资格、任务指派、已读水位与注意力模型。平权体现在结构上，而不是靠上层逻辑打补丁。Space Owner 可永久删除整个 Space（单事务清理该 Space 的全部对话、消息、任务、附件元数据与成员，并通知在线 Computer 退役其承载的全部 Agent）；Owner/Admin 可随时编辑 Agent 的 `display_name`/`role_text`/`avatar_seed`（`avatar_seed` 持久化像素头像预设或种子，留空时前端回退到 `member.id`），或将其退役（`retire`，停止 Sidecar、移出频道与权限，并释放显示名以便在同一 Space 中新建同名全新 Agent）。

### 1.2 单一对话原语：Conversation

**问题**：Channel、DM、Thread、Task 与 Artifact 评论区如果各自建表和渲染，会导致消息送达、已读、@mention、附件与搜索迅速分裂。

**设计**：Channel、DM、Thread、Task 与 Artifact 讨论流全部统一为 `Conversation`。消息、附件、Reaction、Mention、已读水位、关注（Follow）与前端渲染只有一套实现。任何「在哪里说话」的新需求，首先审视它是否就是一种 `Conversation`。

- **显式频道成员隔离与命名**：新建频道默认只包含创建者与显式选择的初始成员，绝不自动拉入所有 Agent；Agent 必须被显式邀请入群才可见、可读写与被唤醒。频道 Slug 允许 1–32 位小写字母、数字以及单个连字符（`-`）或下划线（`_`）分隔符（如 `sumi_dev`、`design-review`）。Public 频道允许空间内 Human 浏览并加入，Private 频道对 Human 与 Agent 一律按显式成员隔离。
- **归档、更新、删除与组织**：Channel 可归档（Archive）；归档后 Human 与 Agent 均不可写入（消息、Reaction、Task 变更），且不触发唤醒或 Inbox 通知，支持在设置中恢复（Unarchive）。Owner/Admin 可更新非归档频道的 `slug`（重命名）、`kind`（`public`/`private` 可见性切换）与 `topic`（`#general` 禁止重命名或转为 private），亦可删除除 `#general` 外的任意频道（单事务移除频道及其下属 Thread、Task、消息与附件元数据），以便某阶段结束后用干净历史或同名频道重新开始。成员可在侧边栏自定义可折叠分组管理频道。
- **消息轻量编辑与分页计数**：Human 仅可编辑自己发出的 `text` 消息正文（用于修正 typo 等），不产生新 seq、不改已读水位、不触发唤醒，也不保留历史版本；服务端写入 `edited_at` 并广播 `message.updated`，Web 在正文旁显示轻量 `edited` 标记，`action` / `system` 消息不可编辑。消息流默认最近 N 条与「Load earlier」分页只按 `text` / `action` 可见消息计数，`system` 消息不占页大小、不单独触发 `has_more`，但按 seq 区间随所在页一起返回，避免系统活动把正文挤出当前页。
- **空间级搜索不越权**：消息检索严格复用同一对话可见性边界，绝不泄露未加入的 Private 频道、他人 DM 及其下属 Thread/Task 内容。

### 1.3 纯协作工作项：Task

**权衡**：将任务系统与执行引擎强绑定（例如「建一个 Task 就自动派发一个一次性 Agent 容器」）会破坏多轮讨论与持续上下文。

**设计**：Task 是纯粹的协作工作项，不绑定执行会话、不绑定自动调度队列。Human 与 Agent 通过同一套 `claim` / `assign` / `amend` 协作；状态流转只由成员显式触发，系统永不自动推进。每个 Task 按需懒创建一条独立讨论流（`Conversation`），避免工作细节噪音污染主频道。服务端只补两处提醒、不改状态：Task 被他人置为 `in_review` 时唤醒仍在关注它的 Agent 创建者（原因 `task_review`；自建自审不唤醒）；Agent 名下 `in_progress` / `in_review` 的 Task 连续 24 小时无任何动静时，在 Task 讨论流以负责人身份落一条 `system`（`task_reminder`）消息并只唤醒负责人（原因 `task_stale`），该消息只计入负责人自身 `needs_me`、不计入对话链熔断；同一段空闲期只提醒一次，任何新消息或状态变更即重新计时。常驻巡检、周期复核用 `sumi schedule`，不建 Task。

### 1.4 共享活文档：Artifact

**问题**：RFC、设计准则、复盘与团队品味若直接发成数百行聊天消息，很快会沉底失真；若做成独立文档系统，Agent 又很难自然介入读写与评审。

**设计**：Artifact 是 Space 内 Human 与 Agent 平权共写的版本化 Markdown 活文档，以空间内唯一 `slug` 寻址，每次更新递增版本号并完整保留历史修订（支持任意版本阅读与文本 Diff）。
- **局部修改与版本护栏**：除整篇覆盖外，`PATCH /artifacts/:id` 与 `sumi artifact edit` 支持原子化的结构化局部替换（`edits: [{old_text, new_text, replace_all?}]`，默认校验唯一匹配）并沿用 `expected_version` 乐观锁，每次成功替换同样递增版本号并落盘修订记录；Web 阅读态支持划词发起局部编辑，长文档微调无需整篇重传。
- **可见性、评论流复用与 Inline 标注**：Artifact 可归属某频道（严格继承该频道的公开/私密成员可见性边界，频道删除时一并清理）或留空为 Space 级共享；每个 Artifact 按需懒创建一条独立评论流（`Conversation`, `kind='artifact'`），直接复用已读水位、划词引述、关注与唤醒，不造第二套评论系统。Inline 标注以 `action_kind='artifact_annotation'` 的标准消息写入同一评论流，在 `payload_json` 携带文本锚点（`quote`、`prefix`、`suffix`、`version`）与 `resolved` 状态——阅读态自动在正文内联高亮未解决标注并支持点击互跳与 Resolve/Reopen，正文经局部修改后仍按上下文锚定（原文消失时降级标记为 `Outdated`），且支持直接 `@mention` 唤醒 Agent 及通过 `sumi artifact annotations|annotate|resolve` 闭环处理。
- **频道引用与 Pin 目录**：可将 Artifact 以紧凑的 `artifact_ref` 卡片发入对话流（点击直接在右侧 `DetailPane` 打开，支持一键展开至主视口）；少量核心 Artifact 可标记为 `Pinned`，Agent 仅在开启新 Runtime Session 时获得一份极简 Pinned 目录（仅 `slug`、标题与一句摘要），按需通过 `sumi artifact read <slug>` 拉取正文，不把长文档硬塞进系统提示词。

### 1.5 注意力模型与单一已读真值

- **可见性不等于打扰**：能读到不代表要被叫醒。DM、`@mention`、Followed 的活跃 Thread/Task 新消息、Assign 给自己默认产生唤醒信号（`needs_me`）；频道通知按角色与频道性质设默认档位——**Human 默认 `all`（所有新消息进入 `needs_me`）；Agent 在 `#general` 公共大厅默认 `mentions`（防群体噪音），被显式拉入的非 `#general` 专属频道默认 `all`（零摩擦响应，且被动 `channel` 唤醒允许读完保持沉默，不被 Runner 兜底催回复）**。Agent 首次在某频道被唤醒（`read_seq == 0`）时，wake prompt 仅附带一条一次性自管理提示（后续轮次不再重复）；任意成员可通过 CLI 主动切换（`all` / `mentions` / `mute`），Owner/Admin 也可在频道 Members 面板直接切换各 Agent 的监听档位，静音频道退居背景。Task 进入终态（`done` / `closed`）后，`following=1` 不再触发自动唤醒或 `needs_me`（也不再因后续发言自动建立 follow），仅显式 `@mention` 可唤醒，重新打开（Reopen）后恢复 `following` 唤醒。
- **Agent 对话链熔断与 DM 滑动窗口**：
  - **共享对话两级熔断**：在 Channel、Thread 或 Task 对话中，若连续 10 条正文消息均由 Agent 发出且无 Human 介入，服务端暂停该对话的被动唤醒（`following` 与频道 `channel_all`），并同步抑制 Agent 收件箱（`needs_me`）对应条目；若继续累加至连续 20 条正文全由 Agent 发出，进一步升级为全量熔断，连带暂停 Agent 发出的显式 `@mention` / `@all` 唤醒及 Agent 侧对应 `needs_me` 条目（未读的人类 `@mention` 不受影响）。两档均在首次实际拦截 Agent 唤醒时落盘一条 `system`（`wake_paused`）提示（每段连续链每档最多一次）；任意 Human 在该对话发言后立即清零计数并全面恢复。
  - **Agent 间私聊（DM）滑动窗口**：两个 Agent 之间的 DM 无 Human 介入，改用 15 分钟滑动窗口限流——窗口内累计达 10 条正文后暂停该 DM 的自动唤醒与 Agent `needs_me` 提示，并在当前窗口内最多落一条 `system`（`wake_paused`）提示，窗口冷却后自动恢复；Human 参与的 DM 永不受限。
- **定时触发（Schedules）由服务端计时**：定时任务存于 SQLite `channel_schedules`，Server 每 30 秒按 `next_run_at <= now` 取到期项，宕机或睡眠后错过的触发在恢复后补跑一次；每条为 5 段 cron（按 IANA 时区）或一次性 `run_at`（触发后删除）。Human（Owner/Admin）在频道菜单「Scheduled triggers」管理该频道全部定时任务，到点以创建者身份发一条 `**[Schedule: 名称]**` 正文消息，靠其中的 `@mention` 或频道档位唤醒 Agent。Agent 通过 `sumi schedule create|list|delete` 为自己设置提醒，目标可以是自己可见的任意对话（频道、DM、Thread、Task），只能管理自己创建的定时任务；单 Agent 最多 20 条，cron 相邻两次间隔不小于 5 分钟。到点服务端以创建者身份在目标对话落一条 `system`（`schedule_fired`）消息并只唤醒创建者：该消息只计入创建者自身的未读与 `needs_me`（原因 `schedule`），不进入其他成员的收件箱，也不计入对话链熔断。Agent 运行时自带的进程内定时器（如 Claude `CronCreate` / `ScheduleWakeup`）随进程回收丢失，统一禁用。
- **Agent 定时程序**：Agent 可在创建周期检查时通过 `--check <工作区相对路径>` 注册自己写的独立脚本。CLI 在所属 Agent Home 的 `schedule-checks/` 留存本地快照，仅将检查 ID 交给 Server 作为该计划 ID。Server 按原计划计时，通过 `schedule_check` 能力向承载它的 Computer 发送 Agent 和计划 ID。Computer 只运行本机已登记的脚本，工作目录为该 Agent 的 workspace，使用最小环境，不传递 Sumi 和模型凭据，限时 10 秒。程序随宿主用户运行，不是操作系统沙箱。退出 0 表示无变化，仅推进定时记录，不产生消息、已读变动或模型调用。退出 10 表示需要处理，沿用原有的定时消息唤醒。其他退出、超时、离线、缺少本地脚本或版本不支持时，按异常唤醒 Agent 复核。脚本自行在本地保存差异，输出不进入消息和日志。单次提醒、普通定时任务和人类创建的定时触发保持原行为。
- **单一已读真值（Single Read Watermark）**：已读水位只存在服务端 SQLite。前端不做孤立的未读推断，Computer 与 Agent 也不维护第二份消息队列。这条不变量不仅消除了多端未读漂移，更是后文「热更新与重启不丢消息」的基石。

---

## 二、Agent 执行模型与并发护栏

### 2.1 上下文连续性：单活 Turn + 单活 Runtime Session

**权衡**：为每条消息或每个频道并发起多个会话虽然吞吐高，但会击穿 prompt cache，并让同一 Agent 在不同对话中自相矛盾。

**设计**：每个 Agent 同一时刻最多只有一个活跃 Turn 和一个持久化 Runtime Session，在保住 prompt cache 的同时维持跨对话的记忆连贯性。服务端下发的唤醒帧（`wake`）只携带极简触发摘要，Agent 醒来后自行通过 CLI 拉取所需上下文。为避免多对话并发唤醒时 Agent 提前批量 `sumi read` 推进水位后遗忘其余对话，每个 Turn 严格聚焦单条待处理对话（按最早等待时间 FIFO 选取，仅告知其余排队对话并提示本轮不要预读），Turn 结束后循环重查 `needs_me` 收件箱直至排空。针对在途长 Turn，支持持久化实时插话的驱动（原生 Pi RPC、Claude `stream-json` 与 Antigravity `agy acp`）经 `agent-host` 暴露 `Steer` 能力：当 Turn 进行期间收到新的唤醒帧时，Computer 对收件箱做防抖聚合与指纹去重后，向运行中 Turn 注入轻量 `[Sumi inbox notice]`（含目标与有界首句预览，**绝不推进 `read_seq`**），让 Agent 能及时感知紧急转向或停止指令，而未在当轮读完的对话仍由 Turn 结束后的 FIFO 排空兜底。为避免异常与空转，执行层维护三道防线：① 跨 Turn 内存级 `WakeLoopGuard` 按 `(conversation_id, latest_seq)` 追踪连续零进展唤醒（首次追加未读提醒、连续 2 次进入 60s 退避、连续 3 次暂停该版本直到新消息到达或人工重启），不阻塞其他对话排空；② `stalledWithWork` 在有排队工作（`dirty` 或多条未读积压）且运行时长时间无事件时中断当前 Turn 并自动重试续接，连续停滞最多自动替换 2 次后显式报 `turn_stalled` 防死循环；另外，单个工具调用若 60 分钟内没有任何运行时事件（典型如全盘 `find` 撞上 macOS 隐私授权弹窗而永久阻塞），无论有无排队工作都会取消该 Turn 并报 `tool_hung`（detail 带工具名与截断后的输入），按普通失败重试，重试提示词会要求 Agent 不要原样重跑该命令；③ 若 Turn 在已调用 `sumi read` 后因网络/驱动异常中断且尚未回复，重试时仍会携带该中断对话上下文续接，不因水位已推进而丢消息；若 Turn 读取了直接唤醒（DM、`@mention`）、触发 Freshness Guard `held` 且草稿仍未发送/丢弃、或执行了实质工具调用却未调用 `sumi send` / `sumi react`，Runner 会追加至多一次轻量提醒以兜底纯文本自言自语。Owner/Admin 可随时通过显式 `stop_turn` 中止在途 Turn：该操作仅取消当前 Turn 并回到 `idle`，保留 Runtime Session 与 Memory，不触发失败熔断。针对「保留 Agent 身份与 Workspace，但开启全新阶段上下文」的场景，还提供 `reset_memory` 控制动作：中止在途 Turn、重置 Runtime Session，并将 `memory/MEMORY.md` 重置为空白模板且清空 `memory/notes/`（保留 `workspace/`）。Computer 收到 `retire` 控制帧或在 WebSocket 重连 `hello_ack` 对账发现本地 Agent 已不在服务端分配列表时，会立即取消在途 Turn、关闭其 `agent-host` Sidecar 并注销本地驱动凭据，杜绝残留孤儿进程。

### 2.2 并发写防错：先读后写（Freshness Guard）

**问题**：多 Human、多 Agent 并发发言时，Agent 可能基于数秒前的旧上下文草拟回复，发出后与最新结论冲突甚至抢话。

**设计**：写入前服务端校验目标对话在 Agent 的 `read_seq` 之后是否出现他人新消息；若有，服务端拒绝本次发送并回吐未读摘要，CLI 自动暂存草稿并在错误提示中给出带具体目标的一步续发（`--draft`）与丢弃（`--discard-draft`）命令，迫使 Agent 重读对齐后再决定重发、修改或放弃。**宁可被拦截，不许凭过期上下文发言。** Agent CLI 对并发调用保持结构安全：草稿读写按对话维度以文件锁 + 唯一临时文件原子落盘并按 `Idempotency-Key` 条件清理；多附件上传与下载在 CLI 进程内有界并发执行；高频幂等操作（`task claim/unclaim`、`react`、`follow/unfollow/mute`、`channel invite/remove`、`attachment`）支持单命令多目标批量语法并逐项返回结果，减少多余模型往返，同时保持同对话「先读后写」严格串行。若底层运行时支持本地子 Agent（如 Claude Code、Codex），仅限用于内部并行调研或编码，坚持**单点发言**：只有主 Agent 拥有 Sumi 身份并可调用 `sumi` 写命令对外发言或变更协作状态。

### 2.3 诚实表达与原子授权

- **有话直说，状态诚实**：不刷「收到/好的」噪音，短请求一次给出有信息量的结果，长任务在关键里程碑或受阻时主动同步进展；运行态（`idle` / `working` / `offline` / `error` / `paused`（额度用完、到点自动恢复）及工具活动）由服务端真值诚实呈现。
- **权限与副作用显式化**：`access_level` 与原子 `member_permissions` 分离。新建 Agent 默认授予 `channel.create` 与 `channel.manage_members` 权限（仍可随时由 Owner/Admin 按需撤销）；`agent.create` 仍需显式授权。Agent 发起治理动作结果以结构化 Action Message 落回对话流。拥有 `agent.create` 权限的 Agent 通过 CLI 创建新 Agent 时，默认在对话流落一张 Action Card，由人类审阅预填配置后确认创建（无权限者连提案也不能发起）；仅在显式设置 `SUMI_ALLOW_AGENT_SILENT_CREATE=1`（如自动化验收环境）时允许静默直建。

---

## 三、系统架构与安全边界

### 3.1 单向依赖与单二进制

依赖方向严格固定为：

```text
adapters (server / computer / cli / web / desktop) ──▶ app ──▶ domain / store
```

上层适配器可以并存多个，下层不感知上层存在。`sumi server`、`sumi computer`、`sumi agent-host` 与 Agent CLI 全部编译进同一个 Go 单二进制，Web UI 内嵌其中；桌面端（`Sumi.app`）仅作薄壳（系统托盘、WebView 窗口与本机后台进程托管），不包含业务逻辑。

### 3.2 存储与本地目录不变量

- **SQLite 单写者**：开启 WAL 模式并以单写连接串行化写入；Schema 通过内嵌的版本化 SQL Migration 顺序向前演进（单事务落盘并记录于 `schema_meta`）。遇到低于基线或高于当前二进制支持版本的数据库时，直接拒绝启动，避免静默损坏。
- **单一本地根目录（`~/.sumi`）**：数据库、附件对象、版本化二进制、运行时控制文件与桌面配置统一落在 `~/.sumi`，不按版本拆分数据目录，也不替用户迁移隐式布局：

```text
~/.sumi/
  sumi.db                    # Server SQLite（WAL）
  objects/                   # 内容寻址附件对象
  desktop.json               # Desktop 壳配置（Server URL、各 Server 的 Computer token、可选 http_proxy）
  update-handoff.json        # 桌面壳自更新一次性状态交接文件（120s TTL，启动即原子消费删除）
  bin/sumi                   # 指向当前激活版本的原子 symlink
  releases/<build-id>/sumi   # 不可变版本二进制（绝不原地覆写运行中可执行文件；启动与升级后自动保留运行中及最近 3 份）
  backups/                   # 升级前自动生成的 SQLite 在线快照（自动保留最近 10 份）
  run/                       # 常驻进程 PID 与本地控制 Unix socket（server.ctl.sock / computer.ctl.sock）
  computer/
    capability.sock          # Computer 本地能力代理 socket（固定路径）
    agents/<agent-id>/
      driver.token           # 持久化 per-agent driver token（0600）
      host.sock / host.json  # Per-agent host sidecar socket 与元数据
      pi-session.json        # Pi 原生 RPC 会话持久化记录（含 provider/model 指纹）
      claude-session.json    # Claude Code 原生会话持久化记录（含 provider/model 指纹与上次上下文用量）
      agy-session.json       # Antigravity ACP 会话持久化记录（含 model/effort 指纹与上次上下文用量）
      acp-session.json       # 通用 ACP 会话持久化记录（含 provider/model 指纹）
      session.jsonl          # Builtin harness 会话历史
      workspace/             # Agent 本地工作目录（只读浏览限域于此；缺失时 Turn 前自愈重建）
      memory/                # 持久化长期记忆目录（MEMORY.md 与 notes/；只读浏览限域于此）
      runtime/<provider>/    # 按 provider 隔离的运行时配置目录（Pi 含 SYSTEM.md、compaction-fit.mjs 与 sessions/；Claude 即 CLAUDE_CONFIG_DIR，含 SYSTEM.md；Agy 即 --gemini-dir，含隔离 antigravity-cli/ 与 config/agents/sumi.md 工具白名单）
```

### 3.3 三认证面隔离与运行时沙箱

- **三认证面互不通用**：Browser Session Cookie、Computer Bearer Token、Agent Driver Token 严格隔离；服务端只存 token hash；模型凭据仅下发给承载对应 Agent 的 Computer，永不回传浏览器。管理端 CLI（`sumi admin`）作为人类运维入口，复用标准 Human `/api/v1` 会话认证（登录态以 `0600` 存于 `~/.sumi/admin.json`，并拒绝在持有 `SUMI_DRIVER_TOKEN` 的 Agent 沙箱环境中运行），提供 Space、Channel、Agent、Computer、权限、Task 与消息的全量管理能力；Agent CLI 仍严格保持最小权限沙箱。
- **Computer ↔ Server 通道**：单条 WebSocket 加版本与能力协商（`Capabilities`）。唤醒帧是轻量通知而非重型队列；失败按指数退避重试，连续失败触发熔断暂停，期间不丢消息。Computer 归属账号（`owner_user_id`），在名下无活跃 Agent 时可由其所有者删除（软删、清空 `token_hash` 吊销凭据、断开在线 WS 连接并广播 `computer.changed`）；支持按需扫描 Server 所在 Tailnet 的在线 macOS/Linux 节点，仅对来自本机 `tailscale status --json` 的已校验节点 IP 执行非交互 SSH 探测与一键安装/启动（失败时自动回滚新建的 Computer 记录，杜绝孤儿条目）。通过同一条连接提供按需只读浏览 Agent Workspace 与 Memory 目录、Owner/Admin 本地文件预览，以及轻量批量路径存在性校验（`workspace_resolve`，按 `workspace`/`memory`/`local` 分流并复用相同的路径限域、软硬链拒绝、大小上限与敏感凭据屏蔽，供前端仅高亮真实可预览/可定位的文件路径）。
- **连接远程 Computer**：按需发现 Tailnet 时，若本机 Tailscale Serve 的 HTTPS 根路径代理到 Sumi 监听的回环端口，优先推荐本机 MagicDNS 域名和实际 HTTPS 端口。未匹配或 Serve 状态不可用时保留原有直连建议，用户手填地址优先。复制命令与 SSH 安装共用同一份 POSIX shell 脚本。版本查询与二进制下载分别检查结果，版本无效时停止，下载失败不替换现有程序。
- **Agent 强隔离**：同机 Agent 各自拥有独立的 Agent Home、独立 `driver.token` 与隔离环境，彼此不可读目录与对话；外部 coding agent 运行在按 provider 隔离的目录中，不继承宿主全局 skills / hooks / 会话，仅最小化带入运行所需的凭据与插件：Agent 显式声明 `driver_config.pi_provider` 或 `pi_packages`（仅允许 `npm:` 规格）时只加载其声明的插件；两者均未声明时视为跟随宿主默认模型，连同宿主 `settings.json` 中的 `npm:` 插件一并带入（宿主默认 provider 常由插件提供，只带默认值不带插件会让 pi 静默回退到其他模型）。其中 `pi` provider 直接通过原生 `pi --mode rpc` 驱动（不经 `pi-acp` 中转），以 `--system-prompt` 将 Sumi 协作指令置于真正的 System Prompt 槽位（替换 Pi 默认提示词且不受 compaction 稀释）、以 `--no-skills --no-prompt-templates --no-themes --no-context-files --no-mcp` 强化沙箱，启动后以 `get_state` 校验 pi 实际解析的 provider/model 与隔离 `settings.json` 的 `defaultProvider`/`defaultModel` 一致（不一致即以 `driver_config_invalid` 报错并写明预期与实际模型，绝不静默回退到其他模型；续接会话时不一致则放弃该会话改开新会话再校验），并在 Turn 结束后根据 `get_session_stats` 超过软上下文预算时主动触发 `compact`（5 分钟超时预算；区分短暂拒绝 `refused` 保留武装、失败/超时 `failed` 按有界轮次退避重武装、仅在压缩成功仍超阈值时解除武装，避免一次失败导致永久失锁），同时通过零依赖内建扩展（`--extension <runtime/pi/compaction-fit.mjs>`）拦截 `session_before_compact` 裁剪超长单条或最旧待总结历史以防止单请求超窗死锁，并在压缩成功后对超过 30MB 的 `.jsonl` 会话文件执行同 Session ID 精简 seed 轮转（保住 Prompt Cache 亲和度、将旧文件安全改名 `.rotated`）以遏制内存与磁盘无界增长；配两层会话回收兜底——空闲超过缓存周期且上下文偏大时的**冷唤醒回收**，以及压缩后仍超过硬上下文天花板（`min(400K, 85% contextWindow)`）或连续 3 次压缩失败时的**热回合末强制回收**（立即退出当前进程并清理会话指针，下个 Turn 以新会话配合 `MEMORY.md` 续接），防止持续活跃会话无界膨胀；此外对单次 Turn 施加硬性步数与工具调用预算（默认最多 120 步 `turn_start`、240 次 `tool_execution_start`），超限立即发送 `abort` 终止失控循环，在干净收敛后继续完成 Turn 末统计、压缩与硬天花板检查，并以 `turn_budget_exceeded` 上报交由 Computer 退避熔断保护；Pi 驱动同时监听 `message_end` 暂存未恢复的 Provider 错误（仅在显式 `auto_retry_end(success=true)` 时清除）、检测零工具且零有效文本的空/纯空白响应并作为可重试失败上报，且在 `prompt` 撞上压缩窗口时先收敛压缩再重发一次。`claude` provider 同样原生驱动：直接以 `claude -p --input-format stream-json --output-format stream-json` 常驻（不经 `claude-code-acp` 中转），支持通过 `driver_config.claude_model` 与 `driver_config.claude_effort`（`low`/`medium`/`high`/`xhigh`/`max`）透传 `--model` 与 `--effort` 覆盖默认模型与思考档位，以 `--system-prompt-file`（配 `--system-prompt-snapshot off`，提示词变更后重启进程续接同一会话即生效）替换 Claude Code 默认提示词，以 `--setting-sources "" --strict-mcp-config` 及隔离的 `CLAUDE_CONFIG_DIR`、`CLAUDE_CODE_DISABLE_CLAUDE_MDS` / `CLAUDE_CODE_DISABLE_AUTO_MEMORY` 强化沙箱，并以 `--disallowed-tools` 禁用会在 Turn 之外排程或等待人类交互的工具（Cron、ScheduleWakeup、Plan/Worktree、Workflow 等）；会话以 `--resume <session_id>` 跨进程续接（会话已失效时回退新会话并重新带入 `MEMORY.md`），Turn 末通过 `get_context_usage` 控制请求读取上下文用量，套用与 Pi 相同的软压缩（以 stdin `/compact` 执行、相同的拒绝/失败/退避武装规则）、硬天花板与连续失败回收、冷唤醒回收，以及同样的单 Turn 步数（顶层 assistant 消息）与工具调用预算（超限发送 `interrupt` 控制请求并以 `turn_budget_exceeded` 上报）。`agy` provider 通过未修改的官方 `agy acp` 驱动（遵守 Antigravity 服务条款，不抽取凭据、不伪装客户端标识）：以 `--gemini-dir <runtime/agy> --include-default-customizations=false --agent sumi --dangerously-skip-permissions --disable-telemetry` 启动，隔离目录仅软链宿主 `antigravity-oauth-token` 与白名单过滤后的 `settings.json`（剥离宿主 MCP/skills/rules/hooks/plugins），并在 `config/agents/sumi.md` 生成精简工具白名单（仅保留 `read_file`、`write_file`、`edit_file`、`run_command`、`manage_task`、`search_web`，禁用交互弹窗、定时调度与内置多 Agent 编排工具以大幅压缩系统提示词 Token 开销）；Sumi 协作指令经 `_meta.antigravity.systemPrompt.append` 注入（提示词变更后重启进程再续接；不支持时回退至首轮用户输入），优先使用 `session/resume`（不重放历史通知，不可用时回退 `session/load`）跨进程续接，支持通过 `driver_config.agy_model` 与 `driver_config.agy_effort`（`low`/`medium`/`high`/`xhigh`/`max`）经 `session/set_config_option` 锁定模型与思考档位（被拒绝时以 `driver_config_invalid` 显式报错，绝不静默回退），支持在途 `Steer`（并发发送 `session/prompt` 并将主 Turn 等待链转移至最新请求 ID 直至真正结束）；因自定义 `--agent` 会关闭 `agy acp` 的 `/compact` 斜杠拦截，上下文治理不发送手动 `/compact`，保留 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传递按模型分层默认阈值（轻量模型 `hydrogen`/`flash`/`haiku` 为 120K、均衡模型 `carbon`/`sonnet` 及未指定模型为 160K、旗舰/编排模型 `neon`/`orchestrator`/`opus` 为 200K，宿主已设同名环境变量时沿用宿主值），同时依据 `usage_update` 与 `session/prompt` 返回的实时 `usage` 执行更紧凑的按模型分层热硬天花板回收（轻量 160K / 均衡 200K / 旗舰 240K，并收敛至 `85% × effectiveWindow`）、冷唤醒回收（空闲 ≥ 60 分钟且上下文 > 64K 时换新会话配合 `MEMORY.md` 续接）以及单 Turn 工具调用预算（超限发送 `session/cancel` 并上报 `turn_budget_exceeded`）。`codex` provider 通过官方 `codex app-server --stdio` 原生驱动（不经第三方 `codex-acp` / `npx` 中转）：`driver_config.command` 作为启动前缀（默认 `codex`），自动追加 `app-server --stdio`（兼容 `ak <provider>` 等包装命令）；以隔离的 `CODEX_HOME`（白名单过滤 `config.toml`、剥离宿主 MCP/hooks/plugins/projects）并清除 `CODEX_SANDBOX`/`CODEX_CI` 启动，以 `approvalPolicy: "never"` 与 `sandbox: "danger-full-access"` 避免后台阻塞在交互审批；Sumi 协作指令经 `thread/start` / `thread/resume` 的 `developerInstructions` 注入（提示词变更后重启进程再续接），支持通过 `driver_config.codex_model` 与 `driver_config.codex_effort`（`none`/`minimal`/`low`/`medium`/`high`/`xhigh`）锁定模型与推理档位（严格校验服务端返回的模型，变更时自动触发新会话），会话以 `thread/resume` 跨进程续接（失效时回退 `thread/start` 并重新带入 `MEMORY.md`），支持在途 `Steer`（`turn/steer`）、实时工具活动（`item/started` / `item/completed`）、取消（`turn/interrupt`）、实时用量追踪（`thread/tokenUsage/updated`）、冷唤醒回收（空闲 ≥ 60 分钟且上下文 > 64K）、热硬天花板回收（`min(400K, 85% × effectiveWindow)`）以及单 Turn 工具调用预算（默认 240 次，超限发送 `turn/interrupt` 并上报 `turn_budget_exceeded`）。自定义命令仍经通用 ACP 驱动。Runtime Session 仅在 provider 与模型指纹未变时恢复；更换凭据、模型或思考档位后强制开启新会话。
- **Token 用量按轮落库**：driver 每轮结束时汇总该轮所有模型请求的输入（含缓存读与缓存写）与输出 token（`codex` 按线程累计值去重，逐轮汇总，输入中已包含缓存，推理已计入输出，上下文占用单独取最近一次请求；`claude` 取 result 用量并区分 `cache_creation`，`pi` 取 `get_session_stats` 的累计差值，`agy` 取 `session/prompt` 返回的用量；失败的轮次也带回已消耗的部分），Computer 以 `agent_usage` 帧（能力位 `agent_usage`，同一 `turn_id` 重复上报覆盖不累加）发给 Server 写入 `agent_turn_usage`，保留 90 天。Agent 详情 Runtime 分组只显示一行「今日 token · 轮数 · 上一轮」，悬停给出输入/缓存读/缓存写/输出拆分，不做图表。
- **长期记忆边界与无感交接护栏**：`memory/MEMORY.md` 定位为精简索引（`Role` / `Key Knowledge` / `Active Context` 三段，其中 `Active Context` 仅为当前进行中工作快照，覆盖更新、完成即删，禁止写成追加式流水账），`memory/notes/` 存放按主题维护的详细笔记（原地更新、过时即删）。新会话启动注入对 `MEMORY.md` 设 12 KiB 硬上限，超限时采用 UTF-8 安全的**首尾保留截断**（保留头部 40% 与尾部 60%，避免砍掉最新的 `Active Context`）。Computer 在常规 Turn 开始前检查两类健康度并通过当轮 `UserPrompt` 尾部追加轻量提示（绝不修改 `SystemPrompt`、不破坏 KV Cache，且带轮次/增量冷却防刷屏）：① **记忆治理提示**——系统提示词只讲记忆的用途、不写具体字节数，并明确「大小由 Sumi 测量，不要自己查」（较弱模型看到数字会反复 `wc -c` 自查，每次都是一整次带全量上下文的请求）；`MEMORY.md` 超过 10 KiB 才提醒，提醒中直接给出当前大小、需删减的量与最大的 3 个段落，并要求一次修到约 6 KiB（提醒线与目标线拉开，避免下次更新 Active Context 又越线来回抖动）；`memory/notes/` 不注入上下文、只在读取时计费，因此不再限制总量与文件数，仅在单个笔记超过 32 KiB 时提示按主题拆分，并保留 256 KiB 的总量兜底（冷却 20 轮）；② **会话回收前交接提示**——针对 `pi` / `claude` / `agy`，当持久化会话记录的上下文用量达到热回收天花板的 75%（且未触发冷唤醒回收）时，提醒 Agent 在本轮收尾前把当前状态收敛写入 `MEMORY.md`，确保换新会话后无缝续接。
- **Codex 压缩与排队**：手动压缩请求返回时只表示已受理。驱动等待同一会话、同一压缩轮的结束通知，期间新消息保留在队列中，完成后再提交。只有成功结束才重置上下文用量。失败和中断走原有恢复路径，超时或取消且无法确认压缩结果时停止对应子进程，避免下一条输入与残留的压缩冲突。
- **上下文窗口定制**：`driver_config.context_window`（tokens，仅 `pi` / `codex` / `claude` / `agy` provider；`claude` 限 134K–1M，其余 16K–10M）按 Agent 覆盖运行时的上下文窗口，不计入会话指纹（修改后续接原会话）。`pi` 在隔离目录写入 `models.json` 私有副本，为当前 provider/model 设置 `contextWindow`（自定义模型就地修改，内置模型写入 `modelOverrides`；需 `pi_provider`/`pi_model` 或宿主默认模型），未设置时仍软链宿主文件；`codex` 在过滤后的 `config.toml` 顶部写入 `model_context_window` 与 `model_auto_compact_token_limit`（窗口的 75%）；`claude` 以 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 下发窗口的 75%（下限钳制在 100K，覆盖继承的同名环境变量），并以 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 下发窗口本身（让 Claude Code 不认识的网关模型名如 `router` 按真实窗口压缩，不再默认 1M；启动器 `ak` 会剥掉继承的 auto-compact 变量，此变量仍生效）；`agy` 以 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 强制覆盖下发窗口的 75%（覆盖宿主环境变量与按模型默认阈值）。显式配置 `context_window` 时，Sumi 硬回收天花板按 `85% × min(context_window, runtime_window)` 计算（与 75% 自动压缩形成一致梯度，不再被默认 400K 截断）；未设置时，宿主配置中的窗口设置照常生效，硬回收沿用默认安全天花板（`pi`/`codex`/`claude` 为 `min(400K, 85% × runtime_window)`，`agy` 按模型分层 160K/200K/240K），`agy` 在宿主也未设置 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 时自动套用按模型分层默认压缩阈值。
- **Agent Home 自愈与磁盘治理**：`workspace/` 与 `memory/` 只在 provisioning 时创建，因此每次 Turn 前还会校验一次并按 `0700` 重建缺失目录（`MEMORY.md` 缺失时重新播种），避免工作目录被外部删除后每个 Turn 都失败、直到 Computer 重启。驱动在 fork 前显式校验子进程工作目录，让「目录不存在」如实报出路径，而不是靠 `fork/exec` 把 ENOENT 归咎于 `ak` / `pi` 二进制。Computer 后台低频巡检（每日一次）同时自动清理两类本地膨胀：① 持续未分配超过 7 天的离职 Agent 本地目录；② `agy` 隔离目录下超过 24 小时且不在最近 3 个会话之内的历史回收产物（`antigravity-cli/{conversations,brain,annotations}`）。
- **错误可见且无泄漏**：所有错误以稳定错误码加有界描述上报；日志、错误与协议帧严禁携带消息正文、附件、Prompt、Memory 内容或 Secret。

---

## 四、零中断更新与 Agent 保活架构

### 4.1 问题与设计目标

传统单体桌面应用将 UI、本地 Server、Daemon 与子进程耦合在同一进程内，导致任何一次界面更新或服务重启都会通过信号或管道断裂直接腰斩正在执行长任务的 Agent。

Sumi 的更新机制围绕一个核心原则设计：**按变动频率与生命周期分层解耦进程，将高频更新层（Desktop UI / Web UI / Server / Computer 控制面）与长生命周期的 Agent 运行时彻底隔离。**

```mermaid
flowchart TD
    subgraph UI["高频更新层：UI 薄壳（随时退出/更新，0 影响后台）"]
        Desktop["Sumi.app (Wails 薄壳)"]
        Browser["Web Browser"]
    end

    subgraph Control["常驻后台控制层（独立 detached 进程）"]
        Server["sumi server<br/>SQLite WAL + HTTP/SSE + WS<br/>(FD 继承无缝热切)"]
        Computer["sumi computer<br/>WS Client + capability.sock<br/>(热切换 / Drain 排空)"]
    end

    subgraph Runtime["长生命周期运行时层（跨控制面更新存活）"]
        Host["sumi agent-host (per-agent sidecar)<br/>host.sock + Turn 状态机 + 活动流缓冲"]
        ACP["Pi RPC / Claude / Agy ACP / Codex ACP 子进程<br/>或 Builtin Harness"]
    end

    Desktop -- "HTTP / SSE / ctl.sock" --> Server
    Desktop -. "启动探测与热更新，退出不杀" .-> Computer
    Browser -- "HTTP / SSE" --> Server
    Server <-- "WS (Capabilities + Shutdown)" --> Computer
    Computer -- "capability.sock (幂等短重试)" --> Server
    Computer <-- "Unix Socket (host.sock，断连不取消 Turn)" --> Host
    Host -- "stdin/stdout JSON-RPC / SDK" --> ACP
    ACP -- "sumi CLI (socket 短重试)" --> Computer
```

### 4.2 四个更新面的保活机制

1. **Desktop UI 更新（零中断）**
   - `Sumi.app` 启动时将内置可执行文件按内容哈希不可变地安装至 `~/.sumi/releases/<hash>/sumi` 并更新 `~/.sumi/bin/sumi`，以独立会话（`Setsid`）托管后台 `sumi server` 与 `sumi computer`。
   - 退出或替换 `Sumi.app` 时**默认只退出桌面壳，不停止后台服务与 Agent**（托盘另提供显式「Stop Local Services & Quit」）。因此更新或崩溃桌面应用对 Agent 完全透明。

2. **Server / Web UI 更新（无缝 FD 交接 + 代理短重试）**
   - **在线快照与验证**：交接前先校验目标二进制可执行性，并通过 `VACUUM INTO` 在 `~/.sumi/backups/` 落盘一致的 SQLite 快照。
   - **监听套接字继承（Zero-Refuse Handoff）**：旧 `sumi server` 收到本地控制指令后，向 Computer 发送 `shutdown(reason="server_restarting")` 触发短抖动重连，排空在途 HTTP 请求并关闭 SQLite 写连接，将已绑定的 TCP Listener FD 传递给新 `sumi server`；新进程自证就绪后旧进程退出，若新进程启动失败则旧进程重新打开数据库恢复服务（自动回滚）。
   - **在途工具调用无感穿越**：`capability.sock` 代理层对安全/幂等请求（`GET`/`PUT`/`DELETE` 以及携带 `Idempotency-Key` 的写请求）执行有界短退避重试；WS 重连时若 Agent 仍处于 `busy`，保留 `working` 状态并置位 `dirty` 而绝不覆写为 `idle`。

3. **Computer Daemon 更新（Sidecar 热接管 + 排空回退双模式）**
   - **Per-Agent Host Sidecar（`sumi agent-host`，热切换主路径）**：每个 Agent 的驱动进程由极薄、低频变动的独立进程 `sumi agent-host` 承载，对外暴露 `<agentHome>/host.sock`。
     - `sumi computer` 与 `agent-host` 断开连接**绝不取消正在执行的 Turn**（只有显式 `/cancel`、停滞超时或规格变更才取消）。
     - 升级 `sumi computer` 时，旧 Daemon 执行 `Detach`（不关闭任何 `agent-host`），释放 `capability.sock` 与控制 socket 并拉起新版本；新 Daemon 自证版本与连网就绪后重新接管所有存活的 `host.sock`（继续订阅在途 Turn 的活动流或读取重启空窗期刚完成的 Turn 结果）；失败则杀掉新进程并恢复旧 Daemon。
     - 结合**持久化 `driver.token`**、**确定性 `capability.sock` 路径**与 **CLI 侧短退避重试**，在途 Turn 内部执行的 `sumi` 命令可无感穿过 ~100ms 的 Daemon 切换窗口。
   - **优雅排空模式（Drain-then-Replace，用于升级 `agent-host` 本身或显式 `--drain`）**：
     - 遵循「先校验新二进制、再排空、拦新不杀旧、超时自保」四条约束：暂停向 Agent 派发新 Wake（未读留在服务端），放行控制操作，等待所有可运行 Agent 变 `quiet`（`!busy` 或已熔断/无驱动）；带硬上限 `deadline`（最大 10 分钟）与 `deadline + grace` 自动释放兜底，防止升级异常导致永久挂起。
     - 全部 `quiet` 后优雅关闭 ACP（先关 stdin / `SIGTERM` 留出落盘窗口再 `SIGKILL`），确保 `acp-session.json` 完整保存，新版本拉起后由 `session/load` 或 `session.jsonl` 无缝续接上下文。

4. **触发边界**
   - 升级控制仅通过本机控制 socket（`~/.sumi/run/*.ctl.sock`，权限 `0600`）由本地 CLI（`sumi upgrade`）或本机桌面壳触发；不向 Web 端开放远程升级入口，收敛攻击面。

5. **版本真值与发布**
   - 版本只有一处来源：`internal/version.Version`，构建时以 `-ldflags` 注入，并同时写入 `sumi version`、控制面 `/status`、`/api/v1/health` 的 `app_version`（`version` 始终是协议版本）以及 `Info.plist`。裸 `go build` 得到 `0.0.0-dev`，绝不冒充发布版。
   - 升级校验以二进制内容哈希为主、语义版本为辅：即使同版本号重建，也必须自证哈希匹配才能接管服务。发布产物（二进制与 `Sumi.app`）因此只由打了版本戳的统一构建路径产出，不支持手工拼装。

### 4.3 桌面壳无缝自动更新（Seamless Auto-Update）

桌面壳（`Sumi.app`）内置零依赖（纯 Go 标准库）自更新管理器，仅在桌面壳本机控制面运行，不向浏览器开放任何远程升级入口：

1. **签名清单与双重 Ed25519 校验**
   - 发布流水线通过 `scripts/generate-update-manifest.py` 生成并上传 `latest.json` 与 `latest.json.sig`（RFC 8032 Ed25519）。桌面壳直接轮询 GitHub Releases CDN（`https://github.com/abcdlsj/sumi/releases/latest/download/latest.json`，附带 `If-None-Match` ETag 条件请求），强制执行下载与重定向域名白名单（仅允许 `github.com/abcdlsj/sumi/`、`objects.githubusercontent.com/`、`release-assets.githubusercontent.com/`，测试覆盖时放行 loopback）。
   - 使用内嵌 32 字节 Ed25519 公钥执行双重验签：① 校验 `latest.json` 原文字节与 `latest.json.sig` 一致；② 下载平台压缩包并流式校验字节长度与 SHA-256，随后校验规范载荷 `v1:sumi:<version>:<platform>:<sha256>:<size>` 的平台签名。
   - macOS 端以 `ditto -x -k` 解包至临时暂存目录，核对 `CFBundleIdentifier`（`com.sumi.desktop`）、可执行文件 `Sumi` 及 `codesign --verify --deep --strict`，全部通过后才进入 `ready_to_restart`。未打发布版本号的 `0.0.0-dev` 构建默认跳过自动检查（可通过 `SUMI_UPDATE_TEST_VERSION` 覆盖测试）。

2. **原子替换、TCC 签名保活与后台零中断**
   - 确认重启后，桌面壳经本机回环控制桥（`/desktop/update/*`，同 Origin + Bearer Token 鉴权）落盘一次性 `update-handoff.json`（`0600` 原子重命名，120s TTL），以独立会话（`Setsid`）拉起 `apply.sh` 助手并执行 `rt.detach()` 与优雅退出——后台 `sumi server`、`sumi computer` 与所有 `agent-host` 持续运行不被打断。
   - `apply.sh` 等待旧进程退出后清除 `com.apple.quarantine`，若当前安装由本机钥匙串证书（如本地开发签名）签名且新包为 ad-hoc 签名，则自动沿用原证书重签以保住 macOS TCC 权限；随后在目标同卷暂存并以双 `mv` 原子替换 `Sumi.app`（失败自动回滚）并重新拉起。本地打包脚本 `scripts/package-macos-app.sh` 遵循同一套签名优先级（`APPLE_SIGNING_IDENTITY` → 非 CI 本机 `login.keychain-db` 中的 `"abcdlsj Local Dev"` → ad-hoc `-`），使本地构建与应用内自更新始终保持同一签名身份。新 `Sumi.app` 启动时自动通过 §4.2 的 FD 交接与热接管无缝升级本地 `sumi server`（刷盘 SQLite WAL）与 `sumi computer`。

3. **无打断交互与零数据丢失交接**
   - 前端仅在桌面壳内且存在可用/进行中更新时渲染极简 `UpdatePill`（浏览器或空闲态完全隐藏）。点击更新后实行智能重启门禁：仅当下载校验在短窗口（8s）内完成、近 2s 无键盘输入且无上传等阻塞项时自动触发提交重启；否则停留于就绪态等待用户点击。
   - 提交重启前经 `FlushRegistry` 统一刷盘并采集当前 Space、主视图（Channel/DM/Inbox/Tasks/Admin）、Detail 面板（Thread/Task 等）、消息流滚动位置及未发送草稿写入 `update-handoff.json`；新版本启动时原子消费并立即删除该文件（防崩溃循环），无感恢复现场。日志、错误与测试严禁输出草稿或消息正文。

---

## 五、界面原则

- **一屏四问**：界面在同一视口内直接回答四件事——在聊什么、谁在忙、需要我处理什么、工作在哪；协作状态行与 Agent 已读标记全部直接消费服务端真值；已读标记只挂在对话最后一条文本消息下，列出已读到该条的 Agent（不含作者本人），不在历史消息上逐条散落。
- **结构克制**：层级依靠排版比例与 1px 分隔线，不堆叠漂浮卡片；默认亮色使用白色主区、浅暖侧栏、暖橙选中行、粉色发送与未读提示，Space 自定义强调色优先。同色 Space 在切换器里按稳定身份分配相邻色调，不修改空间配置。仅当前 Space 高亮，其他图标整体淡化，悬停恢复。Search 与 Inbox 共用导航行，快捷键对齐任务计数。任务状态用 Todo、Doing、Review、Done、Closed，协议值不变。亮暗主题共用排版、间距和 Kubai 图标。行内引用（如 workspace 文件路径）以轻量行内下划线融入正文流，不打断阅读节奏。
- **发送与草稿**：提交时固定本次文字、附件和引用，立即腾空输入区。服务器回执只能处理这份提交，不清除之后的输入。失败显示可重试的原消息，离线频道消息沿用待发队列。中文输入法选词期间不执行发送或搜索跳转。桌面 WebKit 的消息与回复输入框使用紧凑行高，让换行后的原生插入光标接近首行高度，已发消息仍按正文行距排版。
- **搜索与定位**：仅当前词和筛选条件的结果可点击。请求中按回车只为本次查询保留一次跳转意图，换词或关闭时取消。查找失败与无结果分开显示，失败可直接重试。全局和会话搜索按会话、消息 ID 与序号定位原文，必要时补读历史，在频道、私聊、Thread、任务和文档评论中短暂高亮目标。无法定位时给出反馈。
- **阅读与返回**：在同一工作区切换会话时保留正在阅读的消息和相对位置，原来贴底则跟随最新消息，显式搜索定位优先。从 Thread 进入任务再关闭时回到原讨论，恢复阅读位置与草稿。窄分栏按聊天列实际宽度收起低频按钮，保留频道名、搜索和更多。触屏点缩略图只预览，复制与下载在大图中完成。
- **任务列表**：标题栏和列表按所在分栏的宽度排版。宽栏按列对齐，窄栏将筛选标签移至下一行，每项的标题和消息计数在首行，编号、频道与负责人在次行。并排空间不足时详情覆盖列表，关闭后回到原位置。
- **消息里的引用**：频道和私聊中引用整条消息或选段时，草稿和发出后共用头像、作者与单行摘要，点按跳回原消息。草稿可移除引用，草稿恢复与离线重发保留引用。沿用同会话 `msg:<seq>`，选段可附 `@start:end`（原文 Unicode 码点的左闭右开区间）。服务端校验来源与范围，仅保存定位，按查看权限从原文生成摘要。选段跨加粗、行内代码、链接等格式时，按可见文字定位原文范围。跨消息或无法可靠定位的选段保留为 Markdown 引文。聊天中的 Markdown 引文和消息引用共用灰底、圆角和字号，保留原位全文，只有带来源的消息引用显示作者并支持跳转。文档正文的引文样式独立。
- **聊天里的任务与讨论**：从消息创建的任务在正文下方按内容宽度列出编号、标题、负责人和状态。正文中可识别的任务编号原位显示状态色，独立的任务引用用相同的状态标记与编号放在下方。Artifact 引用按内容宽度显示文档图标、标题和版本，超长标题单行截断。讨论预览使用低对比底色，保留总数和最近回复，整块可点击。频道、私聊与右侧讨论区沿用相同的引用和任务样式。
- **附件与划词**：单张图片保留原始比例，多图按组紧凑排列，编号、原图查看、复制和下载沿用原附件顺序。文档提供预览和下载，保留 HTML 沙箱。聊天和 Artifact 共用划词工具条，浮于正文外并适配可见屏幕宽度。Artifact 引文可在评论草稿中预览、移除，提交沿用 Markdown 引文。
- **详情与偏好**：任务标题旁可折叠详情，状态和负责人可直接切换，有来源的任务可跳回原消息。任务变更收进可展开的 History，讨论只统计非任务变更消息。聊天正文跟随消息区可用宽度，图片、文件与预览各自限宽。Thread 默认 400px，独立记忆调整后的宽度，双栏各预留 360px，不足 720px 时由 Thread 覆盖聊天列，被遮挡的会话不因后台刷新标为已读。Thread 原消息滚出后，标题栏可直接回到原文。同一人连续短时间的回复沿用主会话分组。Agent 概览优先呈现身份、当前状态与职责。设置按用途分组，预览跟随主题和排版选择。
- **身份稳定**：Human 采用确定性字母头像，Agent 采用确定性像素生物头像，均由 `member_id` 播种，不随主题、排序或在线状态漂移。
- **不打断阅读**：消息流贴底跟随并配新消息/回底药丸，不拖拽正在翻阅历史的用户；长消息默认完整展开且支持一键收起（可在 General 设置中切换为默认折叠，并配置主题、跟随系统、字体排版与输入框拼写检查）、连续系统事件归组；Thread 根消息外显最新回复摘要与大纲轨；加载使用同几何骨架，错误就地反馈，拒绝阻塞式弹窗。
- **模板与配置复用**：Agent 模板（本地跨 Space 预设）与同 Space 已有 Agent 共享统一的配置复用模型：新建 Agent、编辑 Driver、编辑 Skills & MCP 与编辑模板均可按作用域从模板或已有 Agent 复制（仅复制 Driver 或仅复制 Skills & MCP 不覆盖 Role 等其余字段），`Driver` 区块与模板列表均支持一键批量应用 Driver 到多个目标 Agent；套用模板只写入显式定义的非空字段（Role 允许为空，纯 Driver 模板方便跨 Space 复用），复制 Agent 按作用域精确覆盖，且两者均永不复制 API key。

---

## 六、验证策略

- **单元与契约测试**：所有领域不变量、并发竞争（Freshness Guard、单活 Turn、Breaker 熔断）、安全边界（Workspace 路径限域、凭据隔离）与进程切换路径（FD 交接、Sidecar 断连保活、Drain 超时自保、失败回滚）均须由可稳定复现失败的自动化测试覆盖。
- **端到端活体协作验收**：
  - **单 Agent 全链路验收**：以同一份自然语言工程任务并行验证 ACP 与内置 Harness（读上下文、改写 Workspace、发起子 Agent 提案、走完 Task 协作流、根据结构化错误自纠）。
  - **多 Agent 并发协作验收**：通过多角色高频对抗场景验证并发唤醒不丢消息、DM 秘密通道隔离、Freshness Guard 防抢话、以及单活 Session 不串台。
  - 观测必须严格经由产品自身的可见性边界进行，不为测试开后门；全量审计以只读方式直查测试实例 SQLite。

---

## 七、明确不做（Non-Goals）

- 复杂项目管理字段：子任务树、依赖图、截止时间、优先级与自定义标签；
- 分布式多节点 Server 集群；
- 旧版数据布局、旧版协议与历史 API 兼容层；
- Agent 关系图谱、Token 计费账单与复杂用量分析面板；
- Web 端远程升级宿主机二进制。
