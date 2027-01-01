# Changelog

All notable user-facing changes to Sumi are documented in this file.

## [6.19.0] - 2027-01-01

This release adds inline human message editing, local pre-wake check scripts for agent schedules, and automatic idle continuation for in-progress agent tasks, alongside quiet centered system-activity groups, refined quote and reply surfaces, 27px message avatars, accurate Codex turn usage accounting, and faster iOS Tailnet offline/timeout recovery.

### Added
- **Inline message editing**: Humans can edit their own text messages in place without bumping sequence numbers, re-waking members, or keeping edit history; message pagination now counts text and action cards so system bursts no longer push discussion out of view.
- **Local schedule check scripts**: Agent-registered cron schedules can attach a local workspace check script (`sumi schedule create --check`) that runs in a minimal environment on the Computer, quietly skipping wakes on exit `0` and waking the model only on change (`10`) or failure.
- **Idle task continuation**: Idle agent assignees are nudged to resume `in_progress` tasks with backoff instead of leaving started work stalled.

### Changed
- **Centered system activity & collapsible groups**: Consecutive system events collapse across days into centered, rule-free disclosures with per-day detail when expanded, restoring day headers cleanly after collapsed runs.
- **Quotes, replies & message-row avatars**: Unified chat quotes, Markdown blockquotes, and thread reply surfaces while keeping formatted text selections linked to their source message, and stepped message-row avatars (chat, thread/task detail, and loading skeletons) down one grid size to `27px`.

### Fixed
- **Codex token usage accounting**: Reported full cumulative Codex turns accurately while keeping context-window compaction decisions anchored to the latest request size.
- **iOS Tailnet dial timeouts & offline errors**: Bounded `tsnet` upstream dials to 10s (3s when the target peer is offline) and surfaced deterministic offline/timeout errors cleanly with an explicit Retry action instead of silent retries.

## [6.18.0] - 2026-12-27

This release refreshes the workspace theme, adds structured message quotes and task/artifact references, and hardens agent runtimes with quota-reset pausing, session compaction, fresh-session context rebuild, Codex retry and compaction fixes, and Claude background-task support, alongside Tailscale Serve discovery and broad search, draft, thread, and layout fixes.

### Added
- **Structured message refs & quotes**: Attach clickable message quotes above replies (`sumi send --ref` or selection quoting that stays attached through send) and compact task/artifact links below the body.
- **Quota-reset pausing**: Agents that report a plan-quota reset time pause automatically in a gray paused state with the expected resume time instead of looping on failures.
- **Session compaction & fresh-session context rebuild**: Large agent sessions compact in place instead of rotating, and newly opened sessions rebuild recent conversation work on their first turn.
- **Task review wakes & idle nudges**: Moving a task to `in_review` wakes its creator, and idle agent tasks receive a single 24h nudge.

### Changed
- **Workspace theme & typography**: Refreshed light and dark surfaces with layered paper cards matched to iOS native colors, muted inactive space tiles, Noto Emoji reactions, tightened Markdown block spacing, shared chat/thread split widths, and aligned Search and Inbox sidebar navigation.
- **Thread reply flow**: Clicking Reply on a channel message opens the thread detail pane directly with the root message shown at the top, and repeated schedule firings fold into one line.
- **Responsive Tasks & media**: Task rows, filters, and view headers adapt cleanly to narrow split panes, and tall images display at a readable width instead of a narrow strip.

### Fixed
- **Codex & Claude runtime reliability**: Codex aborts non-retryable upstream errors (`401`/`402`/`403`, quota/auth failures) and stalled retry backoffs immediately with upstream error details and queues input until compaction finishes; Claude keeps turns open for background-task follow-ups and declares `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; silent hung tool calls are canceled after an hour, and active runtime models report mid-turn.
- **Computer connect & hot upgrades**: Connect computer detects matching Tailscale Serve HTTPS URLs, validates release downloads across curl and SSH installs, and makes upgrade staging deterministic while stopping half-dead servers after failed handoffs.
- **Drafts, search & navigation**: Preserved new drafts while a message is sending, fixed global search cancelling itself on re-render and jumping to stale results on Enter, restored reading and back-navigation context, prevented accidental hidden download taps on touch devices, and kept cached channel members compatible when opening New task.
- **Web, desktop & iOS polish**: Kept multiline composer carets close to text height in desktop WebKit, fixed New artifact dialog crashes, ignored `@mentions` inside code spans and fenced blocks, truncated template chips on narrow screens, kept iOS load errors in English, and used the first changelog paragraph for in-app update notes.

## [6.17.0] - 2026-12-17

This release adds a live agent activity timeline, per-turn token usage, channel active threads, artifact partial edits and trash, server-timed agent schedules, Raft import, and a redesigned computer connect flow with Tailnet discovery, plus faster sync, mermaid zoom, richer media previews, proxy support, and many iOS and web fixes.

### Added
- **Agent activity timeline**: A new Activity tab shows each agent's live tool steps, newest first with day headers, persisted in SQLite with a history API and cached in the browser.
- **Per-turn token usage**: Computers report input, cache read, cache write, and output tokens for every turn (including failed ones). The agent Overview shows today's total, turn count, and the last turn, with a breakdown on hover.
- **Channel active threads**: A drawer lists a channel's active threads, with a done lifecycle.
- **Artifacts**: Partial edits and inline annotations, soft delete to a trash that humans can restore from or empty, diffs against any base version with split view and line numbers, and automatic refresh on reconnect.
- **Schedules and automation**: Agents can create their own server-timed wakes, channels support cron schedules, and GitHub webhooks are formatted natively.
- **Import from Raft**: Settings can import channels and local agents from Raft.
- **Computers**: A redesigned connect modal with Tailnet discovery and SSH auto-install, an optional install step in the generated curl command, host load, memory, and disk metrics, one-click remote upgrade, and deleting computers that have no active agents.
- **Proxy support**: A configurable HTTP proxy for agent subprocesses and the updater, with system proxy detection, a probe, and network failure hints.
- **Media and previews**: Inline mp3 and other audio playback, inline video previews, a unified image lightbox with 1:1 zoom, sandboxed HTML previews with fullscreen, and mermaid diagrams that fit the width with zoom, pan, and expand.
- **Search**: The Cmd+K palette gains scope, channel, and author filters plus artifact hits, and matches are underlined inline in the message stream.
- **Backup and restore**: A `sumi backup` / `sumi restore` CLI and role presets for multi-agent collaboration.
- **iOS**: Automatic discovery of and connection to Sumi servers on the built-in Tailnet, an offline message outbox, dictation, and a notification bridge.
- **Messages**: `@all` in the mention picker, preserved single line breaks, more code highlighting languages with automatic language detection, and verified agent file links with copy-path controls.

### Changed
- **Performance**: gzip responses, SQLite FTS5 search and indexes, parallel bootstrap, and incremental SSE patches speed up loading and sync.
- **Agent memory guidance**: The system prompt no longer states byte limits, and Sumi now measures memory itself. `MEMORY.md` notices fire above 10 KiB and ask for one trim to about 6 KiB. Notes only get a notice when a single file exceeds 32 KiB or the total exceeds 256 KiB.
- **Mobile**: The space switcher is a bottom sheet, and an Artifacts tab is added.
- **Mermaid theming**: Every diagram type follows the app theme, with flat hairline borders and embedded fonts.
- **Limits**: The maximum attachment upload size rises from 25 MiB to 100 MiB.

### Fixed
- **Computer reliability**: Prevented duplicate computer daemons and split-brain turns, aligned Claude and Agy auto-compact with context tracking, and stopped the session recycle notice from making agents end turns early.
- **iOS connectivity**: Hardened Tailnet reconnect, backoff retry, and SSE recovery, and prevented stale `index.html` caching from causing a blank screen.
- **Messages and unread state**: Messages are always refetched on open before they are marked read, and the space channel and unread or mention badges are preserved when switching spaces.
- **Search**: Fixed search lag, blanking, and unwanted auto-jumps, and the mobile keyboard viewport.
- **agy extensions**: Agent extension settings now discover agy skills and MCP servers in the current `~/.gemini/config` layout, so items such as `cua-driver` appear for agy agents.
- **Polish**: Markdown is stripped from one-line previews, CJK text in inline code keeps its size, retired agent avatars keep their identity, and tasks auto-follow their creator and assignee.

## [6.16.0] - 2026-12-09

This release adds whitelisted `<details>`/`<summary>` collapsible blocks in Markdown messages, per-agent Claude model and effort overrides, and a desktop sidebar Reload pill when `Sumi.app` is replaced on disk, alongside macOS relaunch hardening, UI/icon polish, and attention/inbox fixes.

### Added
- **Collapsible `<details>`/`<summary>` Markdown blocks**: Safely renders whitelisted `<details>` and `<summary>` blocks in messages (including `open`, nested blocks, inline summary formatting, and full Markdown/mention/file-link rendering inside) without enabling raw HTML.
- **Per-agent Claude model & effort overrides**: Added `claude_model` and `claude_effort` configuration support in the Claude driver and agent settings UI.
- **Desktop sidebar Reload pill**: Automatically detects when the local `Sumi.app` bundle is replaced on disk and shows a one-click Reload pill in the sidebar.

### Changed
- **Sidebar & web surface polish**: Refined the sidebar reconnecting bar into a docked strip with an inline server trigger, switched `UpdatePill` from Unicode glyphs to kubai icons, and added subtle dark top inset highlights, quint motion curve, press scale, and balanced headings.

### Fixed
- **macOS app relaunch reliability**: Hardened the macOS `Reload` and auto-update relaunch helper against LaunchServices teardown races by stripping inherited launch env vars, retrying with `open -n`, and verifying the new process PID.
- **Attention & inbox consistency**: Aligned the artifact chain limit, inbox unfollow behavior, and terminal task space unread dots.
- **Makefile default version**: Derived the default `Makefile` `VERSION` from the latest git tag.

## [6.15.0] - 2026-12-08

This release migrates web icons to kubai-icons, polishes menus, Settings, Members drawer, and floating surfaces, defaults newly joined channel agents to all-message notifications with an inline notification switcher, accelerates iOS built-in Tailnet startup and foreground reconnect, and adds automatic cleanup for old release and session files.

### Added
- **Default agent channel `notify=all` & Members switcher**: Agents joining a channel now default to receiving all channel messages (`all`) with a first-visit hint, and humans can toggle each agent's channel notification mode (`All` / `Mentions` / `Mute`) directly inside the channel Members drawer.
- **Automatic hygiene pruning**: Automatically prunes old release archives, backups, and stale agent session artifacts to keep disk usage bounded.

### Changed
- **Web icon migration & UI polish**: Migrated icons from `lucide-react` to `kubai-icons-react/line`, tightened context/header menus and floating surface borders, redesigned Settings with a structured sidebar and single-section view, and unified the message composer focus ring.
- **iOS Tailnet startup & foreground reconnect**: Accelerated built-in Tailnet (`tsnet`) startup with asset caching, direct-race dialing, proxy hook, and trimmed builds, and improved foreground reconnect, dead-socket recovery, and native zoom/touch ergonomics.

### Fixed
- **Compact detail drawers & Members alignment**: Split narrow drawers (`members`, `human`, `channel_tasks`, `channel_artifacts`) into their own width bucket so they no longer inherit expanded workspace widths, and aligned Members panel controls and header counters.
- **Narrow-pane text & activity labels**: Prevented single-line header and row text squeezing across narrow panes and preserved spaces in sanitized agent activity tool labels.

## [6.14.0] - 2026-12-07

This release adds channel rename closure with in-channel rename notices and a previous-slug CLI fallback, and refines channel group hierarchy across the desktop sidebar and mobile Home view.

### Added
- **Channel rename closure**: Renaming a channel now inserts a compact `channel_renamed` action notice (`renamed #old to #new`) into the conversation stream and stores `previous_slug` as a fallback alias in `sumi` CLI target resolution so in-flight agent turns and old `#slug` references keep resolving until the old slug is reused.

### Changed
- **Channel group hierarchy**: Refined grouped channel presentation on the desktop sidebar and mobile Home view, folding ungrouped channels into a collapsible `ungrouped` group when custom groups exist and tightening grouped channel indentation.

## [6.13.0] - 2026-12-07

This release adds per-agent Skills & MCP configuration with driver-scoped host discovery and marketplace package aggregation, embeds user-space Tailnet (`tsnet`) in the iOS app with faster cold starts and smoother edge-swipe navigation, bundles Space Grotesk/Mono fonts across native shells, and defaults space switching to the first visible channel.

### Added
- **Per-agent Skills & MCP configuration**: Added dedicated Skills and MCP configuration per agent with driver-scoped host discovery, per-item selection, skill deduplication grouped by source directory, and tri-state marketplace/plugin package toggles in the agent DetailPane.
- **Embedded iOS Tailnet (`tsnet`)**: Embedded a user-space Tailscale (`tsnet`) stack with a local loopback proxy in the iOS app for zero-config remote access, along with cold-start optimizations and a redesigned launch screen.
- **Bundled native fonts**: Bundled `Space Grotesk` and `Space Mono` across the macOS Desktop and iOS native shells for consistent typography offline.

### Changed
- **Space switching default**: Switching spaces now defaults to the first visible channel.
- **Skills & MCP DetailPane layout**: Placed the Skills & MCP tab ahead of Workspace and refined list row alignment, typography, and spacing to match the standard DetailPane system.

### Fixed
- **iOS & mobile Web ergonomics**: Eliminated iOS edge-swipe back jank with layered views, fixed mobile send tap-to-blur drops, and refined mobile onboarding and login layouts.

## [6.12.0] - 2026-12-07

This release redesigns the mobile Home view with collapsible grouped channel lists and quick jump, adds iOS touch gestures (left-edge swipe back and lightbox swipe-down dismiss) and a downward-arrow keyboard dismiss button, unifies hover tooltips with a Sumi-styled `TooltipHost`, aligns the Tasks grid and mobile headers, and emits channel join notices.

### Added
- **Redesigned mobile Home view**: Rebuilt mobile Home with `--bg` grouped cards, a top `Jump to channel or agent…` bar, channel sorting (`Unread first` / `Default order` / `A–Z`), synced collapsible Channel Groups with rolled-up unread/@ badges, automatic folding of overflow read channels (`Show N more`), and richer Agent activity rows.
- **iOS touch navigation gestures**: Added touch-only left-edge swipe-right back navigation for full-screen `DetailPane` and `ConversationView` (disabling WKWebView back/forward gestures so in-app swipes take priority) plus downward-swipe dismiss and horizontal gallery swipes in `ImageLightbox`, without affecting desktop.
- **Mobile composer & channel header ergonomics**: Added a downward-arrow keyboard dismiss button while typing on mobile, an inline channel switcher in compact headers, collapsed secondary header actions into a `More` menu, and tuned mobile typography and safe-area spacing.
- **Unified `TooltipHost` & channel join notices**: Replaced raw browser hover tooltips with a Sumi-styled `TooltipHost` (using native `750ms` hover delay), and emitted subtle channel join system notices when members join a channel.

### Fixed
- **Tasks grid alignment & mobile `ViewHeader` overflow**: Aligned `TasksView` headers and rows on a shared CSS Grid on desktop, switched to a compact two-line mobile layout, prevented `HeaderTabs` wrapping, and split mobile `ViewHeader` into two rows so action buttons are never pushed off-screen.
- **Compact channel header title truncation**: Fixed premature channel title truncation in compact mobile headers.

## [6.11.0] - 2026-12-06

This release adds a channel-level Artifacts header button and side drawer, clickable inline `artifact:<slug>` chips across message streams and comments, and a universal expand/collapse toggle for the right-hand DetailPane so Artifacts, threads, tasks, and channel drawers can be read comfortably side by side.

### Added
- **Channel Artifacts header shortcut & side drawer**: Added an **Artifacts** button (with channel artifact count) next to Tasks/Members in the channel header that opens a `ChannelArtifactsDetail` drawer supporting `All` / `Pinned` filtering, quick channel-scoped artifact creation, and back-navigation from individual artifact views.
- **Inline `artifact:<slug>` clickable chips**: Automatically recognizes `artifact:<slug>` references in plain text, inline code, and `[label](artifact:slug)` links across channel messages, thread/task comments, and artifact bodies, rendering compact chips with resolved titles/versions that open the target Artifact directly in the right-hand detail pane.
- **Universal DetailPane expand & collapse**: Added an expand/collapse toggle button (`«` / `»`) to `PaneHeader` for all right-hand detail panes (Artifacts, Threads, Tasks, Agents, Channel Artifacts/Tasks/Members), widening the pane for comfortable reading (temporarily collapsing the left sidebar to a 56px rail on narrower viewports) and restoring the previous width and sidebar state on collapse or close.

## [6.10.0] - 2026-12-06

This release adds in-file search for text/code attachment and local file previews, fullscreen mode (up to 600% zoom) for the image lightbox, inline attachment placeholders with draft persistence across conversations, a redesigned Desktop and iOS server picker, a full-bleed iOS app icon with mobile ergonomics fixes, and Go-derived macOS deployment target metadata.

### Added
- **In-file search in text & local file previews**: Added a `Cmd+F` / `Ctrl+F` search bar (`DocumentSearchBar`) to `DocumentPreviewModal` and `LocalFilePreviewModal` with match counter, `Aa` case-sensitivity toggle, `Enter` / `Shift+Enter` wrap-around navigation, and highlight support across plain text, Shiki-highlighted code, and rendered Markdown.
- **Fullscreen image lightbox**: Added a fullscreen toggle (`F` shortcut) to `ImageLightbox` using the native Fullscreen API with an automatic full-viewport dark canvas fallback, raising maximum zoom to `600%` with a translucent auto-revealing bottom HUD.
- **Inline attachment placeholders & draft persistence**: Added 1-based attachment indices (`[Image #1]`, `[File #2: name]`) in the composer and rendered messages, and preserved pending uploaded attachments in conversation drafts when switching channels or threads.

### Changed
- **Desktop & iOS server picker and mobile ergonomics**: Redesigned the server connection and switching UI across Desktop and iOS, replaced the iOS floating switcher button with a `window.__SUMI_IOS__` native bridge in Settings, prevented automatic keyboard popup when opening channels on touch devices, and refined mobile typography and Agents list spacing.
- **macOS deployment target derivation**: Derived the macOS minimum OS version directly from the Go toolchain during packaging and release manifest generation so `LC_BUILD_VERSION`, `Info.plist`, and `latest.json` stay aligned (`13.0`).

### Fixed
- **iOS app icon, bottom safe-area gap, and LAN/Tailscale HTTP**: Switched to a full-bleed opaque iOS `AppIcon.png` (removing the black squircle border), fixed the white gap above the iOS Home Indicator, and enabled `NSAllowsArbitraryLoads` so the iOS app can connect to self-hosted plain HTTP servers on LAN or Tailscale.

## [6.9.0] - 2026-12-05

This release adds per-member channel pinning, agent-side `sumi search` with Artifact coverage, channel incoming webhooks with `@mention` wakeups, Mobile Web UI Step 2 (tap-to-action sheet, narrow-screen Admin/Settings, clamped menus/modals, and PWA support), automatic HTTPS `Secure` session cookies behind reverse proxies, `Reload window` in `Cmd+K`, and low-frequency automatic background disk hygiene.

### Added
- **Per-member channel pinning**: Pin favorite public or private channels to the top of the sidebar (across Default, Unread first, A–Z, and channel groups) via the sidebar context menu or channel header button.
- **Agent space search (`sumi search`)**: Exposed space-wide message and Artifact search to the `sumi` CLI (`sumi search <query> [--in <target>] [--scope all|messages|artifacts] [--limit N]`) while strictly enforcing private channel and DM visibility boundaries.
- **Channel incoming webhooks**: Added admin-managed incoming webhook tokens per channel (`POST /api/v1/webhooks/incoming/{token}`) and an **Incoming webhooks** management modal in the channel menu so CI, PR, cron, or alert messages can post into a channel and wake `@mentioned` agents.
- **Mobile Web UI Step 2 & PWA**: Replaced desktop hover toolbars on touch viewports with a tap-to-open bottom message action sheet (quick reactions, reply, quote, create task, copy text/link), adapted `AdminPanel` and `Settings` for narrow screens with scrollable tabs and section-jump pills, clamped `Modal` and `Menu` strictly inside small viewports, and added `manifest.webmanifest` plus `apple-touch-icon.png` / PWA icons.
- **Manual window reload in `Cmd+K`**: Added a **Reload window** action to the command palette for intentional refreshes in the desktop app and browser.
- **Automatic low-frequency disk hygiene**: Added a daily background server sweep to reclaim orphaned attachment objects (`~/.sumi/objects/`) older than 24h and a daily Computer daemon sweep to reclaim local directories of agents unassigned for over 7 days (online-only with `.unassigned_since` grace markers).

### Changed
- **Reverse-proxy HTTPS `Secure` cookies**: Session cookies now automatically enable the `Secure` flag whenever a request arrives over TLS or `X-Forwarded-Proto: https`, allowing a single Sumi instance to serve both local HTTP and reverse-proxied HTTPS seamlessly.

## [6.8.0] - 2026-12-05

This release introduces Space-scoped versioned Artifacts for living team documents, complete with full revision history, inline diffs, dedicated comment streams, channel reference cards, agent CLI support (`sumi artifact`), and automatic pinned directory injection on new agent sessions.

### Added
- **Space-scoped versioned Artifacts**: Added `artifacts` and `artifact_revisions` storage with revision history, pinning (without bumping revisions), optional channel-scoped visibility inheritance (preserving private channel isolation and cascade cleanup), and real-time SSE synchronization.
- **Artifact comment streams & channel reference cards**: Extended conversations with an `'artifact'` kind so each Artifact lazily spins up its own discussion stream with read cursors, text-selection quoting, Inbox/Search integration, and auto-follow wakeups; added compact `artifact_ref` channel cards that open directly in the detail pane.
- **Agent CLI & Pinned directory**: Added `sumi artifact list|read|revisions|create|update|pin|unpin|share|delete` and `artifact:<slug>` conversation targeting, plus a compact Pinned Artifacts directory injected when an agent starts a fresh runtime session.
- **Web Artifacts UI**: Added the **Artifacts** sidebar view and `Cmd+K` command entry, compact grouped list (`All` / `Pinned` / `Channel`), right-hand `DetailPane` with version selector, inline diff, pin/edit/share actions, selection-quote commenting, and one-click expand to a centered full-viewport reader/editor.

## [6.7.0] - 2026-12-04

This release fixes attachment downloads inside the macOS desktop app via native Save dialogs, adds one-click image copy (`Copy` button and `Cmd+C`) for fast cross-channel pasting, and improves agent task state visibility and `sumi send` stdin heredoc ergonomics.

### Added
- **Copy image for quick pasting**: Added a **Copy** button to inline image hover toolbars and the image lightbox (plus `Cmd+C` / `Ctrl+C` in the lightbox) backed by native macOS `NSPasteboard` in `Sumi.app` and Async Clipboard API in browsers, with improved paste fallback for `clipboardData.items`.
- **Agent task state & CLI ergonomics**: Surfaced task status and assignee context on agent wake/read/send, added latest-tail `sumi read` behavior, and accepted stdin heredoc input in `sumi send`.

### Fixed
- **Desktop attachment downloads**: Intercepted `<a download>` links in the desktop shell and routed them through a native macOS Save File dialog (`/desktop/save-file`) so downloading images, documents, and files works reliably inside WKWebView.

## [6.6.2] - 2026-12-04

This release fixes agent restart to properly respawn the computer sidecar process and updates `ryn` to `v0.1.1` so stuck Pi RPC subprocesses are automatically recycled after failed aborts or prompt errors.

### Fixed
- **Agent restart sidecar respawn**: Restarting an agent now tears down and respawns its sidecar process cleanly instead of reusing a stale or wedged sidecar instance.
- **Pi RPC subprocess recovery**: Updated `github.com/abcdlsj/ryn` to `v0.1.1` to recycle stuck `pi --mode rpc` subprocesses after failed aborts or prompt errors.

## [6.6.1] - 2026-12-03

This release standardizes macOS desktop code-signing identity resolution so local builds and in-app auto-updates preserve macOS TCC permissions consistently.

### Changed
- **macOS local code signing**: Local desktop builds now resolve signing identities in order (`APPLE_SIGNING_IDENTITY` → local `"abcdlsj Local Dev"` certificate in `login.keychain-db` on non-CI hosts → ad-hoc `-`), aligning local builds with the in-app updater's TCC permission preservation.

## [6.6.0] - 2026-12-03

This release migrates CLI agent drivers to the standalone `ryn` SDK (`v0.1.0`), adds in-conversation search (`Cmd+F`), local file preview modal, task unread badges with Mark all read, customizable agent pixel avatars with 256 preset colorways, Codex model/effort overrides, and lower-friction `sumi` CLI task and message workflows.

### Added
- **Unified `ryn` SDK drivers**: Migrated `codex`, `claude`, `pi`, `agy`, and `acp` CLI drivers to `github.com/abcdlsj/ryn v0.1.0`, surfacing live `runtime_model` in agent UI.
- **Codex model & effort controls**: Added `codex_model` and `codex_effort` overrides in driver configuration and agent settings UI.
- **Agent pixel avatars & runtime controls**: Persisted `avatar_seed` with 16 curated presets, 256 colorway combinations, dice shuffle, `Seed` (name-seed) toggle, avatar Save flow, and unified runtime action confirmations.
- **In-conversation search**: Added `Cmd+F` search bar in conversations with automatic history loading and message jump.
- **Local file preview modal**: Added standalone preview modal for local files referenced in messages with restored `.md-doc` Markdown typography rhythm.
- **Task unread indicators**: Surfaced task unread badges, added **Mark all read**, and synchronized space-level unread dots.
- **CLI ergonomics**: Added `--body-file` and safer literal newline handling for `sumi send`, plus `@me`/`@name` shortcuts, batch operations, and atomic status + comment updates for `sumi task`.

## [6.5.0] - 2026-12-03

This release adds native Codex `app-server` support, channel rename and visibility controls, a Settings About page, and fixes CJK IME input duplication and lightbox scroll loss.

### Added
- Native Codex `app-server` driver support for running Codex agents directly in Sumi.
- Channel management controls to rename channels and toggle public/private visibility.
- Settings **About** section displaying app version, update checks, and GitHub links.
- Agent model badge pill displayed next to agent names in member hover cards.
- Default `channel.create` and `channel.manage_members` permissions for newly created agents.

### Fixed
- Preserved message list scroll position after closing the image lightbox.
- Fixed duplicate character insertion during CJK IME composition in the composer.
- Added `UILaunchScreen` to the iOS app `Info.plist` for proper full-screen display.

## [6.4.1] - 2026-12-03

This release adds an offline fallback screen, text-selection quote replies, default `Cmd/Ctrl+Enter` sending, and unified computer pairing in the Computers view.

### Added
- Offline fallback page in the desktop/web client when the server is unreachable.
- Text-selection quote reply in conversations.
- Default `Cmd/Ctrl+Enter` send shortcut in the composer.
- Moved desktop computer pairing into the Computers view with custom server URL support.
