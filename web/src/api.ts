import type { SpaceAccent } from "./accent";
import type { ReactionEmoji } from "./emojis";

export type MemberKind = "human" | "agent";
export type AccessLevel = "owner" | "admin" | "member";
export type Permission = "agent.create" | "channel.create" | "channel.manage_members";
export type DriverKind = "acp" | "builtin";
/** `paused`: the provider quota is used up and the Agent retries on its own at `resume_at`. */
export type RuntimeState = "idle" | "working" | "offline" | "error" | "paused";
export type ConversationKind = "public" | "private" | "dm" | "thread" | "task" | "artifact";
export type TaskStatus = "todo" | "in_progress" | "in_review" | "done" | "closed";
export type NotifyLevel = "all" | "mentions" | "mute";

export interface User {
  id: string;
  email: string;
  display_name: string;
  created_at: string;
}

export interface Space {
  id: string;
  slug: string;
  name: string;
  accent: SpaceAccent;
  owner_member_id: string;
  event_seq: number;
  created_at: string;
  has_unread?: boolean;
  needs_attention?: boolean;
}

export type ACPProvider = "pi" | "codex" | "claude" | "agy";
export type AgyEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type CodexEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type MCPTransport = "stdio" | "http";

export interface MCPServerConfig {
  name: string;
  host_source?: string;
  transport?: MCPTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface HostSkillItem {
  name: string;
  description?: string;
  path: string;
  source: string;
  source_dir?: string;
  group?: string;
}

export interface HostMCPItem {
  id: string;
  name: string;
  source: string;
  transport: MCPTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  env_keys?: string[];
  header_keys?: string[];
}

export interface HostExtensionsCatalog {
  skills: HostSkillItem[];
  mcp_servers: HostMCPItem[];
}

/** Browser-facing driver config; the API key is never returned, only whether one is set. */
export interface DriverConfigView {
  base_url?: string;
  model?: string;
  api_key_set?: boolean;
  provider?: ACPProvider;
  command?: string[];
  /** pi only: per-agent provider override written into the isolated pi settings. */
  pi_provider?: string;
  pi_model?: string;
  pi_packages?: string[];
  /** agy only: per-agent model slug and thinking effort applied via ACP session config options. */
  agy_model?: string;
  agy_effort?: AgyEffort;
  /** codex only: per-agent model and reasoning effort passed to codex app-server. */
  codex_model?: string;
  codex_effort?: CodexEffort;
  /** claude only: per-agent model and thinking effort passed to claude CLI (--model, --effort). */
  claude_model?: string;
  claude_effort?: ClaudeEffort;
  /** pi, codex, claude and agy: per-agent context window override in tokens. */
  context_window?: number;
  /** pi, codex, claude and agy: explicit per-agent MCP server allowlist. */
  mcp_servers?: MCPServerConfig[];
  /** pi, codex, claude and agy: explicit per-agent skill directory allowlist. */
  skill_dirs?: string[];
}

export type DriverConfigInput =
  | { base_url: string; model: string; api_key?: string }
  | {
      provider?: ACPProvider;
      command?: string[];
      pi_provider?: string;
      pi_model?: string;
      pi_packages?: string[];
      agy_model?: string;
      agy_effort?: AgyEffort;
      codex_model?: string;
      codex_effort?: CodexEffort;
      claude_model?: string;
      claude_effort?: ClaudeEffort;
      context_window?: number;
      mcp_servers?: MCPServerConfig[];
      skill_dirs?: string[];
    };

export interface AgentInfo {
  computer_id?: string;
  role_text: string;
  avatar_seed?: string;
  driver_kind: DriverKind;
  driver_config?: DriverConfigView;
  runtime_state: RuntimeState;
  runtime_model?: string;
  focus_conversation_id?: string;
  last_error_code?: string;
  last_error_detail?: string;
  /** When a paused Agent retries on its own; set only while paused. */
  resume_at?: string;
  runtime_state_updated_at?: string;
  /** Ephemeral in-turn progress, present only while working. */
  activity?: AgentActivity;
}

export interface ChannelThread {
  thread_conversation_id: string;
  root_message_id: string;
  root_author_id: string;
  root_author_name?: string;
  root_preview: string;
  reply_count: number;
  latest_seq: number;
  read_seq: number;
  done_seq: number;
  unread_count: number;
  following: boolean;
  done: boolean;
  active: boolean;
  last_reply_at: string;
  last_reply_author?: string;
  last_reply_preview?: string;
}

export interface AgentActivityStep {
  id?: string;
  tool: string;
  input?: string;
  output?: string;
  error?: string;
  status: "running" | "done" | "error";
  started_at?: string;
  duration_ms?: number;
}

export interface AgentActivity {
  tool?: string;
  stalled_seconds?: number;
  retry_attempt?: number;
  retry_max?: number;
  retry_reason?: string;
  steps?: AgentActivityStep[];
}

/** Token totals over a set of turns; input_tokens includes cached_input_tokens, which includes cache_write_tokens. */
export interface AgentUsageTotals {
  turns: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
}

export interface AgentTurnUsage {
  turn_id: string;
  conversation_id?: string;
  model?: string;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  tool_calls: number;
  duration_ms: number;
  outcome: "completed" | "failed" | "stopped";
  ended_at: string;
}

export interface AgentUsageSummary {
  since: string;
  totals: AgentUsageTotals;
  last_turn?: AgentTurnUsage;
}

export interface AgentActivityHistory {
  steps: AgentActivityStep[];
  focus_conversation_id?: string;
  updated_at?: string;
}

/** Strips common Markdown syntax into a clean single-line plain-text preview. */
export function stripMarkdownPreview(body: string): string {
  return body
    .replace(/\r\n/g, "\n")
    .replace(/```[a-zA-Z0-9_+-]*\s*\n?([\s\S]*?)```/g, " $1 ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => (alt.trim() ? alt : "[image]"))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d+\.)[ \t]+)+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strips internal driver error wrappers like "ryn[protocol_error/pi/run_turn]: " for compact UI labels. */
function compactRetryReason(reason: string): string {
  return reason.replace(/^ryn\[[^\]]+\]:\s*/i, "").trim();
}

/** True when in-turn activity should render with warning emphasis (stalled, or retrying before any tool runs). */
export function activityIsWarning(a?: AgentActivity): boolean {
  if (!a) return false;
  if (a.stalled_seconds) return true;
  return Boolean(a.retry_attempt && !a.tool);
}

/** Describes in-turn activity, e.g. "Running execute", "execute: no output for 12 min", or "Retrying (2/3): API Error: 500". */
export function activityLabel(a?: AgentActivity): string | null {
  if (!a?.tool && !a?.stalled_seconds && !a?.retry_attempt) return null;
  const retryPrefix = a.retry_attempt
    ? a.retry_max && a.retry_attempt <= a.retry_max
      ? `Retrying (${a.retry_attempt}/${a.retry_max})`
      : `Retrying #${a.retry_attempt}`
    : "";
  if (a.stalled_seconds) {
    const base = `${a.tool || "tool"}: no output for ${Math.max(1, Math.round(a.stalled_seconds / 60))} min`;
    return retryPrefix ? `${retryPrefix} · ${base}` : base;
  }
  if (a.tool) {
    return `Running ${a.tool}`;
  }
  if (a.retry_reason) {
    const clean = compactRetryReason(a.retry_reason);
    return clean ? `${retryPrefix}: ${clean}` : retryPrefix;
  }
  return retryPrefix || null;
}

export interface Member {
  id: string;
  space_id: string;
  kind: MemberKind;
  display_name: string;
  access_level: AccessLevel;
  permissions?: Permission[];
  agent?: AgentInfo;
  notify_level?: NotifyLevel;
  created_at: string;
}

export interface ComputerMetrics {
  cpu_count?: number;
  load1?: number;
  mem_total_mb?: number;
  mem_used_mb?: number;
  disk_free_gb?: number;
  disk_total_gb?: number;
  updated_at?: string;
}

export interface Computer {
  id: string;
  /** The owner's member id in this Space; absent when the owner has left it. */
  owner_member_id?: string;
  name: string;
  hostname: string;
  os: string;
  connection_status: "online" | "offline";
  daemon_version?: string;
  acp_providers?: ACPProvider[];
  metrics?: ComputerMetrics;
  last_seen_at?: string;
  created_at: string;
}

export interface TailnetPeer {
  id: string;
  hostname: string;
  dns_name?: string;
  ip: string;
  os: "macos" | "linux";
  online: boolean;
  connected: boolean;
  ssh_reachable?: boolean;
  sumi_installed?: boolean;
  sumi_path?: string;
  sumi_version?: string;
  sumi_running?: boolean;
  arch?: string;
  probe_error?: string;
}

export interface TailnetDiscoveryResult {
  available: boolean;
  reason?: string;
  self_hostname?: string;
  self_dns_name?: string;
  self_ip?: string;
  suggested_server_url?: string;
  peers: TailnetPeer[];
}

export interface TailnetConnectResult {
  computer: Computer;
  installed: boolean;
  started: boolean;
  version?: string;
}

export interface ChannelWebhook {
  id: string;
  space_id: string;
  conversation_id: string;
  name: string;
  token_prefix: string;
  created_by_member_id: string;
  created_by_display_name?: string;
  last_used_at?: string;
  created_at: string;
}

export interface ChannelSchedule {
  id: string;
  space_id: string;
  conversation_id: string;
  name: string;
  cron_expr: string;
  timezone: string;
  prompt_markdown: string;
  enabled: boolean;
  created_by_member_id: string;
  created_by_display_name?: string;
  last_run_at?: string;
  next_run_at: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export interface Conversation {
  id: string;
  space_id: string;
  kind: ConversationKind;
  slug?: string;
  topic?: string;
  parent_conversation_id?: string;
  root_message_id?: string;
  task_id?: string;
  next_seq: number;
  read_seq: number;
  unread_count: number;
  mention_count: number;
  notify_level?: NotifyLevel;
  following: boolean;
  pinned?: boolean;
  peer_member_id?: string;
  peer_display_name?: string;
  peer_kind?: MemberKind;
  peer_runtime_state?: RuntimeState;
  archived_at?: string;
}

export interface Task {
  id: string;
  space_id: string;
  number: number;
  channel_id: string;
  channel_slug?: string;
  source_message_id?: string;
  conversation_id?: string;
  title: string;
  description: string;
  status: TaskStatus;
  creator_member_id: string;
  assignee_member_id?: string;
  assignee_display_name?: string;
  assignee_kind?: MemberKind;
  revision: number;
  message_count: number;
  unread_count?: number;
  created_at: string;
  updated_at: string;
}

export interface Artifact {
  id: string;
  space_id: string;
  slug: string;
  title: string;
  summary: string;
  channel_id?: string;
  channel_slug?: string;
  conversation_id?: string;
  pinned: boolean;
  current_version: number;
  body_markdown?: string;
  creator_member_id: string;
  creator_display_name?: string;
  creator_kind?: MemberKind;
  updated_by_member_id: string;
  updated_by_display_name?: string;
  updated_by_kind?: MemberKind;
  deleted_at?: string;
  deleted_by_member_id?: string;
  deleted_by_display_name?: string;
  deleted_by_kind?: MemberKind;
  message_count: number;
  unread_count?: number;
  created_at: string;
  updated_at: string;
}

export interface ArtifactRevision {
  id: string;
  artifact_id: string;
  version: number;
  title: string;
  summary: string;
  body_markdown: string;
  change_note?: string;
  author_member_id: string;
  author_display_name?: string;
  author_kind?: MemberKind;
  created_at: string;
}

export interface ArtifactRefPayload {
  artifact_id: string;
  slug: string;
  title: string;
  summary?: string;
  version: number;
  channel_slug?: string;
  pinned?: boolean;
}

export interface ArtifactEdit {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
}

export interface ArtifactAnnotationPayload {
  quote: string;
  prefix?: string;
  suffix?: string;
  version: number;
  resolved?: boolean;
  resolved_by_member_id?: string;
  resolved_by_name?: string;
  resolved_at?: string;
}

export interface ArtifactAnnotation {
  message_id: string;
  seq: number;
  author_member_id: string;
  author_display_name?: string;
  author_kind?: MemberKind;
  body_markdown: string;
  created_at: string;
  annotation: ArtifactAnnotationPayload;
  anchored: boolean;
}

export interface Attachment {
  id: string;
  index?: number;
  space_id: string;
  uploader_member_id: string;
  name: string;
  media_type: string;
  size_bytes: number;
  message_id?: string;
  created_at: string;
}

export interface ReactionGroup {
  emoji: ReactionEmoji;
  count: number;
  member_ids: string[];
  reacted: boolean;
}

export interface ThreadReplyPreview {
  message_id: string;
  seq: number;
  author_member_id: string;
  author_display_name?: string;
  author_kind?: MemberKind;
  preview: string;
  created_at: string;
}

export type ActionCardType = "agent.create" | (string & {});
export type ActionCardStatus = "pending" | "executed" | "dismissed";

export interface ActionCardPayload<P = Record<string, unknown>, R = Record<string, unknown>> {
  version: number;
  card_type: ActionCardType;
  status: ActionCardStatus;
  title: string;
  description?: string;
  params?: P;
  result?: R;
  executed_by_member_id?: string;
  executed_by_name?: string;
  executed_at?: string;
}

export interface AgentCreateCardParams {
  display_name?: string;
  role_text?: string;
  computer_id?: string;
  driver_kind?: DriverKind;
  driver_config?: DriverConfigView;
}

export interface AgentCreateCardResult {
  agent_id: string;
  display_name: string;
}

export interface AgentCreateProposal {
  message_id: string;
  conversation_id: string;
  proposed_by_name?: string;
  params: AgentCreateCardParams;
}

export interface Message {
  id: string;
  space_id: string;
  conversation_id: string;
  seq: number;
  author_member_id: string;
  author_display_name?: string;
  author_kind?: MemberKind;
  kind: "text" | "action" | "system";
  body_markdown: string;
  action_kind?: string;
  payload_json?: string;
  mention_all?: boolean;
  reply_count?: number;
  thread_conversation_id?: string;
  last_reply_at?: string;
  latest_replies?: ThreadReplyPreview[];
  attached_tasks?: Task[];
  attachments?: Attachment[];
  reactions?: ReactionGroup[];
  refs?: MessageRef[];
  created_at: string;
}

/** A structured reference shown above a message body; display fields are current as of the read. */
export interface MessageRef {
  kind: "message" | "task" | "artifact";
  id: string;
  conversation_id?: string;
  seq?: number;
  author_member_id?: string;
  author_display_name?: string;
  author_kind?: MemberKind;
  excerpt?: string;
  number?: number;
  status?: TaskStatus;
  title?: string;
  slug?: string;
  version?: number;
  missing?: boolean;
}

export type MeetingStatus = "recording" | "done";
export type MeetingSource = "mic" | "system";
export type MeetingCapture = "mic" | "mic+system";

export interface Meeting {
  id: string;
  space_id: string;
  channel_id: string;
  conversation_id: string;
  card_message_id: string;
  title: string;
  started_by_member_id: string;
  started_by_display_name?: string;
  agent_member_id?: string;
  agent_display_name?: string;
  capture: MeetingCapture;
  timezone: string;
  status: MeetingStatus;
  segment_count: number;
  artifact_id?: string;
  artifact_slug?: string;
  started_at: string;
  ended_at?: string;
}

export interface MeetingSegment {
  seq: number;
  source: MeetingSource;
  speaker?: string;
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface MeetingCardPayload {
  meeting_id: string;
  thread_conversation_id: string;
  title: string;
  status: MeetingStatus;
  agent_display_name?: string;
  segment_count?: number;
  duration_ms?: number;
  artifact_id?: string;
  artifact_slug?: string;
}

export interface InboxItem {
  conversation_id: string;
  kind: ConversationKind;
  title: string;
  parent_slug?: string;
  task_number?: number;
  task_id?: string;
  artifact_id?: string;
  artifact_slug?: string;
  unread_count: number;
  mention_count: number;
  needs_attention: boolean;
  reason: string;
  latest_seq: number;
  latest_author_name?: string;
  latest_preview?: string;
  latest_at: string;
  following: boolean;
  notify_level: NotifyLevel;
}

export interface PairingInfo {
  id: string;
  hostname: string;
  os: string;
  status: "pending" | "confirmed" | "expired";
  expires_at: string;
}

export interface ChannelGroup {
  id: string;
  space_id: string;
  name: string;
  position: number;
  collapsed: boolean;
  conversation_ids: string[];
  created_at: string;
}

export interface WorkspaceFileNode {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink?: boolean;
  size: number;
  mtime_ms: number;
}

export interface WorkspaceListing {
  root_path: string;
  path: string;
  entries: WorkspaceFileNode[];
}

export interface WorkspaceFileContent {
  path: string;
  size: number;
  mtime_ms: number;
  binary: boolean;
  mime_type?: string;
  encoding?: "utf8" | "base64";
  content: string;
}

export interface ResolvedAgentFile {
  input: string;
  scope: "workspace" | "memory" | "local" | "";
  path?: string;
}

export interface AgentReadProgress {
  member_id: string;
  read_seq: number;
}

export interface SearchHit {
  message_id: string;
  conversation_id: string;
  conversation_kind: ConversationKind;
  conversation_title: string;
  parent_conversation_id?: string;
  parent_slug?: string;
  root_message_id?: string;
  task_id?: string;
  task_number?: number;
  artifact_id?: string;
  artifact_slug?: string;
  seq: number;
  author_member_id: string;
  author_display_name: string;
  author_kind: MemberKind;
  snippet: string;
  created_at: string;
}

export interface ArtifactSearchHit {
  artifact_id: string;
  slug: string;
  title: string;
  summary?: string;
  channel_id?: string;
  channel_slug?: string;
  version: number;
  pinned: boolean;
  snippet: string;
  updated_at: string;
}

export interface RaftImportChannelCandidate {
  source_id?: string;
  source_name: string;
  slug: string;
  kind: string;
  already_exists: boolean;
}

export interface RaftImportAgentCandidate {
  source_id?: string;
  source_dir?: string;
  display_name: string;
  role_text?: string;
  has_local_files: boolean;
  has_memory_md: boolean;
  memory_bytes: number;
  notes_count: number;
  workspace_file_count: number;
  already_exists: boolean;
}

export interface RaftImportPreviewResult {
  raft_home?: string;
  local_scan_warning?: string;
  channels: RaftImportChannelCandidate[];
  agents: RaftImportAgentCandidate[];
}

export interface RaftImportExecuteInput {
  computer_id?: string;
  raft_home?: string;
  channels: { slug: string; kind?: string; topic?: string }[];
  agents: {
    source_dir?: string;
    display_name: string;
    role_text?: string;
    driver_kind: DriverKind;
    driver_config: DriverConfigInput;
    migrate_files: boolean;
  }[];
}

export interface RaftImportItemOutcome {
  kind: "channel" | "agent";
  name: string;
  status: "created" | "skipped" | "failed";
  id?: string;
  memory_copied?: boolean;
  notes_copied?: number;
  workspace_files_copied?: number;
  error?: string;
}

export interface RaftImportExecuteResult {
  channels_created: number;
  channels_skipped: number;
  channels_failed: number;
  agents_created: number;
  agents_skipped: number;
  agents_failed: number;
  items: RaftImportItemOutcome[];
}

export interface RetiredMember {
  id: string;
  kind: MemberKind;
  display_name: string;
  role_text?: string;
  avatar_seed?: string;
  retired_at: string;
}

export interface BootstrapData {
  space: Space;
  current_member: Member;
  members: Member[];
  retired_members?: RetiredMember[];
  conversations: Conversation[];
  channel_groups?: ChannelGroup[];
  inbox: InboxItem[];
  tasks: Task[];
  artifacts?: Artifact[];
  computers: Computer[];
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(path, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = data?.error;
    throw new ApiError(resp.status, err?.code ?? "internal", err?.message ?? `HTTP ${resp.status}`);
  }
  return data as T;
}

export const api = {
  health: () => request<{ ok?: boolean; status?: string; version: number | string; app_version?: string; web_hash?: string }>("/api/v1/health", { cache: "no-store" }),
  me: () => request<{ user: User; spaces: Space[] }>("/api/v1/auth/me"),
  register: (email: string, password: string, display_name: string) =>
    request<{ user: User }>("/api/v1/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, display_name }),
    }),
  login: (email: string, password: string) =>
    request<{ user: User }>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request<{ ok: boolean }>("/api/v1/auth/logout", { method: "POST" }),
  createSpace: (slug: string, name: string) =>
    request<{ space: Space; member: Member }>("/api/v1/spaces", {
      method: "POST",
      body: JSON.stringify({ slug, name }),
    }),
  updateSpace: (spaceSlug: string, patch: { name?: string; accent?: SpaceAccent }) =>
    request<{ space: Space }>(`/api/v1/spaces/${spaceSlug}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteSpace: (spaceSlug: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}`, { method: "DELETE" }),
  listConversationMembers: (spaceSlug: string, convID: string) =>
    request<{ members: Member[] }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/members`),
  inviteToChannel: (spaceSlug: string, convID: string, member_id: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/members`, {
      method: "POST",
      body: JSON.stringify({ member_id }),
    }),
  removeFromChannel: (spaceSlug: string, convID: string, memberID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/members/${memberID}`, { method: "DELETE" }),
  listChannelWebhooks: (spaceSlug: string, convID: string) =>
    request<{ webhooks: ChannelWebhook[] }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/webhooks`),
  createChannelWebhook: (spaceSlug: string, convID: string, name: string) =>
    request<{ webhook: ChannelWebhook; token: string; path: string }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/webhooks`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  deleteChannelWebhook: (spaceSlug: string, convID: string, webhookID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/webhooks/${webhookID}`, { method: "DELETE" }),
  listChannelSchedules: (spaceSlug: string, convID: string) =>
    request<{ schedules: ChannelSchedule[] }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/schedules`),
  createChannelSchedule: (
    spaceSlug: string,
    convID: string,
    body: { name: string; cron_expr: string; timezone: string; prompt_markdown: string },
  ) =>
    request<{ schedule: ChannelSchedule }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/schedules`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateChannelSchedule: (
    spaceSlug: string,
    convID: string,
    scheduleID: string,
    body: { name?: string; cron_expr?: string; timezone?: string; prompt_markdown?: string; enabled?: boolean },
  ) =>
    request<{ schedule: ChannelSchedule }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/schedules/${scheduleID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteChannelSchedule: (spaceSlug: string, convID: string, scheduleID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/schedules/${scheduleID}`, { method: "DELETE" }),
  runChannelScheduleNow: (spaceSlug: string, convID: string, scheduleID: string) =>
    request<{ message: Message }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/schedules/${scheduleID}/run`, { method: "POST" }),
  bootstrap: (spaceSlug: string) => request<BootstrapData>(`/api/v1/spaces/${spaceSlug}/bootstrap`),
  listMessages: (
    spaceSlug: string,
    convID: string,
    markRead = true,
    opts?: { beforeSeq?: number; limit?: number },
  ) => {
    const limit = opts?.limit ?? 100;
    const params = opts?.beforeSeq
      ? `before_seq=${opts.beforeSeq}&limit=${limit}&mark_read=false`
      : `latest=true&limit=${limit}&mark_read=${markRead}`;
    return request<{ messages: Message[]; read_seq: number; following: boolean; done?: boolean; has_more?: boolean; agent_reads?: AgentReadProgress[]; root?: Message }>(
      `/api/v1/spaces/${spaceSlug}/conversations/${convID}/messages?${params}`,
    );
  },
  listChannelThreads: (spaceSlug: string, convID: string) =>
    request<{ threads: ChannelThread[] }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/threads`),
  searchMessages: (
    spaceSlug: string,
    query: string,
    opts?: { conversationID?: string; authorMemberID?: string; scope?: "all" | "messages" | "artifacts"; limit?: number },
  ) => {
    const qs = new URLSearchParams({ q: query });
    if (opts?.conversationID) qs.set("conversation_id", opts.conversationID);
    if (opts?.authorMemberID) qs.set("author_member_id", opts.authorMemberID);
    if (opts?.scope) qs.set("scope", opts.scope);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    return request<{ hits: SearchHit[]; artifacts?: ArtifactSearchHit[] }>(`/api/v1/spaces/${spaceSlug}/search?${qs.toString()}`);
  },
  sendMessage: (
    spaceSlug: string,
    convID: string,
    body_markdown: string,
    reply_to_message_id?: string,
    attachment_ids?: string[],
  ) =>
    request<{ message: Message }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/messages`, {
      method: "POST",
      body: JSON.stringify({ body_markdown, reply_to_message_id, attachment_ids }),
    }),
  addReaction: (spaceSlug: string, messageID: string, emoji: ReactionEmoji) =>
    request<{ reactions: ReactionGroup[] }>(
      `/api/v1/spaces/${spaceSlug}/messages/${encodeURIComponent(messageID)}/reactions/${encodeURIComponent(emoji)}`,
      { method: "PUT" },
    ),
  removeReaction: (spaceSlug: string, messageID: string, emoji: ReactionEmoji) =>
    request<{ reactions: ReactionGroup[] }>(
      `/api/v1/spaces/${spaceSlug}/messages/${encodeURIComponent(messageID)}/reactions/${encodeURIComponent(emoji)}`,
      { method: "DELETE" },
    ),
  startMeeting: (
    spaceSlug: string,
    body: { channel_id: string; title?: string; agent_member_id?: string; capture: MeetingCapture; timezone: string },
  ) => request<{ meeting: Meeting }>(`/api/v1/spaces/${spaceSlug}/meetings`, { method: "POST", body: JSON.stringify(body) }),
  readMeeting: (spaceSlug: string, idOrThread: string, afterSeq = 0) =>
    request<{ meeting: Meeting; segments: MeetingSegment[]; has_more?: boolean }>(
      `/api/v1/spaces/${spaceSlug}/meetings/${idOrThread}?after_seq=${afterSeq}&limit=1000`,
    ),
  appendMeetingSegments: (spaceSlug: string, meetingID: string, segments: MeetingSegment[]) =>
    request<{ meeting: Meeting }>(`/api/v1/spaces/${spaceSlug}/meetings/${meetingID}/segments`, {
      method: "POST",
      body: JSON.stringify({ segments }),
    }),
  endMeeting: (spaceSlug: string, meetingID: string, audioAttachmentIDs: string[]) =>
    request<{ meeting: Meeting }>(`/api/v1/spaces/${spaceSlug}/meetings/${meetingID}/end`, {
      method: "POST",
      body: JSON.stringify({ audio_attachment_ids: audioAttachmentIDs }),
    }),
  uploadAttachment: async (spaceSlug: string, file: File): Promise<Attachment> => {
    const form = new FormData();
    form.append("file", file, file.name);
    const resp = await fetch(`/api/v1/spaces/${spaceSlug}/attachments`, {
      method: "POST",
      credentials: "include",
      body: form,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = data?.error;
      throw new ApiError(resp.status, err?.code ?? "internal", err?.message ?? `HTTP ${resp.status}`);
    }
    return data.attachment as Attachment;
  },
  attachmentURL: (spaceSlug: string, attachmentID: string) =>
    `/api/v1/spaces/${spaceSlug}/attachments/${attachmentID}`,
  markRead: (spaceSlug: string, convID: string, seq = 0) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/read`, {
      method: "POST",
      body: JSON.stringify({ seq }),
    }),
  markDone: (spaceSlug: string, convID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/done`, { method: "POST" }),
  unmarkDone: (spaceSlug: string, convID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/done`, { method: "DELETE" }),
  markAllTasksRead: (spaceSlug: string) =>
    request<{ marked: number }>(`/api/v1/spaces/${spaceSlug}/tasks/mark_read`, { method: "POST" }),
  setNotifyLevel: (spaceSlug: string, convID: string, level: NotifyLevel) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/notify`, {
      method: "PUT",
      body: JSON.stringify({ level }),
    }),
  setMemberNotifyLevel: (spaceSlug: string, convID: string, memberID: string, level: NotifyLevel) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/members/${memberID}/notify`, {
      method: "PUT",
      body: JSON.stringify({ level }),
    }),
  setFollowing: (spaceSlug: string, convID: string, following: boolean) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/follow`, {
      method: "PUT",
      body: JSON.stringify({ following }),
    }),
  setConversationPinned: (spaceSlug: string, convID: string, pinned: boolean) =>
    request<{ ok: boolean; pinned: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/pin`, {
      method: "PUT",
      body: JSON.stringify({ pinned }),
    }),
  listInbox: (spaceSlug: string, filter: "needs_me" | "unread" | "all") =>
    request<{ items: InboxItem[] }>(`/api/v1/spaces/${spaceSlug}/inbox?filter=${filter}`),
  createChannel: (spaceSlug: string, slug: string, kind: "public" | "private", topic: string, member_ids?: string[]) =>
    request<{ conversation: Conversation }>(`/api/v1/spaces/${spaceSlug}/channels`, {
      method: "POST",
      body: JSON.stringify({ slug, kind, topic, member_ids }),
    }),
  listArchivedChannels: (spaceSlug: string) =>
    request<{ conversations: Conversation[] }>(`/api/v1/spaces/${spaceSlug}/channels/archived`),
  updateChannel: (
    spaceSlug: string,
    convID: string,
    patch: { slug?: string; kind?: "public" | "private"; topic?: string },
  ) =>
    request<{ conversation: Conversation }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  archiveChannel: (spaceSlug: string, convID: string) =>
    request<{ conversation: Conversation }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/archive`, {
      method: "POST",
    }),
  unarchiveChannel: (spaceSlug: string, convID: string) =>
    request<{ conversation: Conversation }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/unarchive`, {
      method: "POST",
    }),
  deleteChannel: (spaceSlug: string, convID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}`, {
      method: "DELETE",
    }),
  createChannelGroup: (spaceSlug: string, name: string) =>
    request<{ group: ChannelGroup }>(`/api/v1/spaces/${spaceSlug}/channel-groups`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  updateChannelGroup: (spaceSlug: string, groupID: string, patch: { name?: string; collapsed?: boolean; position?: number }) =>
    request<{ group: ChannelGroup }>(`/api/v1/spaces/${spaceSlug}/channel-groups/${groupID}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteChannelGroup: (spaceSlug: string, groupID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/channel-groups/${groupID}`, {
      method: "DELETE",
    }),
  setConversationGroup: (spaceSlug: string, convID: string, group_id: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/conversations/${convID}/group`, {
      method: "PUT",
      body: JSON.stringify({ group_id }),
    }),
  listAgentWorkspace: (spaceSlug: string, agentID: string, path = "", includeHidden = false) => {
    const qs = new URLSearchParams();
    if (path) qs.set("path", path);
    if (includeHidden) qs.set("include_hidden", "true");
    const q = qs.toString();
    return request<WorkspaceListing>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/workspace${q ? `?${q}` : ""}`);
  },
  readAgentWorkspaceFile: (spaceSlug: string, agentID: string, path: string) => {
    const qs = new URLSearchParams({ path });
    return request<WorkspaceFileContent>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/workspace/file?${qs.toString()}`);
  },
  listAgentMemory: (spaceSlug: string, agentID: string, path = "", includeHidden = false) => {
    const qs = new URLSearchParams();
    if (path) qs.set("path", path);
    if (includeHidden) qs.set("include_hidden", "true");
    const q = qs.toString();
    return request<WorkspaceListing>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/memory${q ? `?${q}` : ""}`);
  },
  readAgentMemoryFile: (spaceSlug: string, agentID: string, path: string) => {
    const qs = new URLSearchParams({ path });
    return request<WorkspaceFileContent>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/memory/file?${qs.toString()}`);
  },
  readAgentLocalFile: (spaceSlug: string, agentID: string, path: string) => {
    const qs = new URLSearchParams({ path });
    return request<WorkspaceFileContent>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/local/file?${qs.toString()}`);
  },
  resolveAgentFiles: (spaceSlug: string, agentID: string, paths: string[], localDirs?: string[]) =>
    request<{ results: ResolvedAgentFile[] }>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/files/resolve`, {
      method: "POST",
      body: JSON.stringify({
        paths,
        local_dirs: localDirs && localDirs.length > 0 ? localDirs : undefined,
      }),
    }),
  createDM: (spaceSlug: string, peer_member_id: string) =>
    request<{ conversation: Conversation }>(`/api/v1/spaces/${spaceSlug}/dm`, {
      method: "POST",
      body: JSON.stringify({ peer_member_id }),
    }),
  listTasks: (spaceSlug: string, status: string, assignee = "") =>
    request<{ tasks: Task[] }>(`/api/v1/spaces/${spaceSlug}/tasks?status=${status}&assignee=${assignee}`),
  getTask: (spaceSlug: string, taskID: string) =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks/${taskID}`),
  createTask: (
    spaceSlug: string,
    payload: { channel_id: string; source_message_id?: string; title: string; description?: string; assignee_member_id?: string },
  ) =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  ensureTaskConv: (spaceSlug: string, taskID: string) =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks/${taskID}/conversation`, { method: "POST" }),
  claimTask: (spaceSlug: string, taskID: string) =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks/${taskID}/claim`, { method: "POST" }),
  unclaimTask: (spaceSlug: string, taskID: string) =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks/${taskID}/unclaim`, { method: "POST" }),
  assignTask: (spaceSlug: string, taskID: string, assignee_member_id: string, reason = "") =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks/${taskID}/assign`, {
      method: "POST",
      body: JSON.stringify({ assignee_member_id, reason }),
    }),
  updateTaskStatus: (spaceSlug: string, taskID: string, status: TaskStatus) =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks/${taskID}/status`, {
      method: "PUT",
      body: JSON.stringify({ status }),
    }),
  amendTask: (
    spaceSlug: string,
    taskID: string,
    payload: { title?: string; description?: string; expected_revision: number },
  ) =>
    request<{ task: Task }>(`/api/v1/spaces/${spaceSlug}/tasks/${taskID}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  pairComputer: (name: string, hostname: string, os: "macos" | "linux") =>
    request<{ computer: Computer; token: string }>(`/api/v1/computers/pair`, {
      method: "POST",
      body: JSON.stringify({ name, hostname, os }),
    }),
  getPairing: (pairingID: string, code: string) =>
    request<{ pairing: PairingInfo }>(
      `/api/v1/pairings/${encodeURIComponent(pairingID)}?code=${encodeURIComponent(code)}`,
    ),
  confirmPairing: (pairingID: string, code: string, name: string) =>
    request<{ computer: Computer }>(
      `/api/v1/computers/pairings/${encodeURIComponent(pairingID)}/confirm`,
      { method: "POST", body: JSON.stringify({ code, name }) },
    ),
  createAgent: (
    spaceSlug: string,
    payload: {
      display_name: string;
      role_text: string;
      avatar_seed?: string;
      computer_id: string;
      driver_kind: DriverKind;
      driver_config: DriverConfigInput;
      source_conversation_id?: string;
      action_card_message_id?: string;
    },
  ) =>
    request<{ agent: Member }>(`/api/v1/spaces/${spaceSlug}/agents`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  dismissActionCard: (spaceSlug: string, messageID: string) =>
    request<{ action_card: ActionCardPayload }>(`/api/v1/spaces/${spaceSlug}/action-cards/${messageID}/dismiss`, {
      method: "POST",
    }),
  updateAgentProfile: (spaceSlug: string, agentID: string, payload: { display_name?: string; role_text?: string; avatar_seed?: string }) =>
    request<{ agent: Member }>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  retireAgent: (spaceSlug: string, agentID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}`, {
      method: "DELETE",
    }),
  updateAgentDriver: (spaceSlug: string, agentID: string, driver_kind: DriverKind, driver_config: DriverConfigInput) =>
    request<{ agent: Member }>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/driver`, {
      method: "PUT",
      body: JSON.stringify({ driver_kind, driver_config }),
    }),
  updateAgentExtensions: (spaceSlug: string, agentID: string, payload: { mcp_servers: MCPServerConfig[]; skill_dirs: string[] }) =>
    request<{ agent: Member }>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/extensions`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  discoverComputerExtensions: (spaceSlug: string, computerID: string) =>
    request<HostExtensionsCatalog>(`/api/v1/spaces/${spaceSlug}/computers/${computerID}/extensions`),
  discoverTailnetComputers: (spaceSlug: string, probe = true) =>
    request<TailnetDiscoveryResult>(`/api/v1/spaces/${spaceSlug}/computers/tailnet?probe=${probe ? "1" : "0"}`),
  connectTailnetComputer: (
    spaceSlug: string,
    payload: { peer_id: string; name?: string; server_url: string; install_if_missing?: boolean },
  ) =>
    request<TailnetConnectResult>(`/api/v1/spaces/${spaceSlug}/computers/tailnet/connect`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteComputer: (spaceSlug: string, computerID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/computers/${computerID}`, {
      method: "DELETE",
    }),
  upgradeComputer: (spaceSlug: string, computerID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/computers/${computerID}/upgrade`, {
      method: "POST",
    }),
  controlAgent: (spaceSlug: string, agentID: string, action: "restart" | "reset_session" | "reset_memory" | "stop_turn") =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/control`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }),
  listAgentActivity: (spaceSlug: string, agentID: string, limit = 100) =>
    request<AgentActivityHistory>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/activity?limit=${limit}`),
  agentUsage: (spaceSlug: string, agentID: string, since: string) =>
    request<AgentUsageSummary>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/usage?since=${encodeURIComponent(since)}`),
  clearAgentActivity: (spaceSlug: string, agentID: string) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/agents/${agentID}/activity`, {
      method: "DELETE",
    }),
  setPermission: (spaceSlug: string, memberID: string, perm: Permission, granted: boolean) =>
    request<{ ok: boolean }>(`/api/v1/spaces/${spaceSlug}/members/${memberID}/permissions/${perm}`, {
      method: "PUT",
      body: JSON.stringify({ granted }),
    }),
  listArtifacts: (spaceSlug: string, opts?: { pinned?: boolean; deleted?: boolean; channel_id?: string; q?: string }) => {
    const q = new URLSearchParams();
    if (opts?.pinned) q.set("pinned", "1");
    if (opts?.deleted) q.set("deleted", "only");
    if (opts?.channel_id) q.set("channel_id", opts.channel_id);
    if (opts?.q) q.set("q", opts.q);
    const qs = q.toString();
    return request<{ artifacts: Artifact[] }>(`/api/v1/spaces/${spaceSlug}/artifacts${qs ? `?${qs}` : ""}`);
  },
  getArtifact: (spaceSlug: string, idOrSlug: string) =>
    request<{ artifact: Artifact }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}`),
  createArtifact: (
    spaceSlug: string,
    input: { title: string; slug?: string; summary?: string; body_markdown?: string; channel_id?: string; pinned?: boolean },
  ) =>
    request<{ artifact: Artifact }>(`/api/v1/spaces/${spaceSlug}/artifacts`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateArtifact: (
    spaceSlug: string,
    idOrSlug: string,
    input: {
      title?: string;
      summary?: string;
      body_markdown?: string;
      edits?: ArtifactEdit[];
      channel_id?: string;
      pinned?: boolean;
      change_note?: string;
      expected_version?: number;
    },
  ) =>
    request<{ artifact: Artifact }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteArtifact: (spaceSlug: string, idOrSlug: string, opts?: { permanent?: boolean }) =>
    request<{ ok: boolean; permanent?: boolean }>(
      `/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}${opts?.permanent ? "?permanent=1" : ""}`,
      {
        method: "DELETE",
      },
    ),
  restoreArtifact: (spaceSlug: string, idOrSlug: string) =>
    request<{ artifact: Artifact }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/restore`, {
      method: "POST",
    }),
  listArtifactRevisions: (spaceSlug: string, idOrSlug: string) =>
    request<{ revisions: ArtifactRevision[] }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/revisions`),
  getArtifactRevision: (spaceSlug: string, idOrSlug: string, version: number) =>
    request<{ revision: ArtifactRevision }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/revisions/${version}`),
  ensureArtifactConversation: (spaceSlug: string, idOrSlug: string) =>
    request<{ artifact: Artifact }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/conversation`, {
      method: "POST",
    }),
  shareArtifact: (spaceSlug: string, idOrSlug: string, conversation_id: string, body_markdown = "") =>
    request<{ message: Message }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/share`, {
      method: "POST",
      body: JSON.stringify({ conversation_id, body_markdown }),
    }),
  previewRaftImport: async (
    spaceSlug: string,
    input: { computerID?: string; raftHome?: string; exportZip?: File | null },
  ): Promise<RaftImportPreviewResult> => {
    const form = new FormData();
    if (input.computerID) form.set("computer_id", input.computerID);
    if (input.raftHome) form.set("raft_home", input.raftHome);
    if (input.exportZip) form.set("export_zip", input.exportZip);
    const resp = await fetch(`/api/v1/spaces/${spaceSlug}/imports/raft/preview`, {
      method: "POST",
      credentials: "include",
      body: form,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = data?.error;
      throw new ApiError(resp.status, err?.code ?? "internal", err?.message ?? `HTTP ${resp.status}`);
    }
    return data as RaftImportPreviewResult;
  },
  executeRaftImport: (spaceSlug: string, input: RaftImportExecuteInput) =>
    request<RaftImportExecuteResult>(`/api/v1/spaces/${spaceSlug}/imports/raft/execute`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listArtifactAnnotations: (spaceSlug: string, idOrSlug: string, status: "open" | "resolved" | "all" = "all") =>
    request<{
      artifact_id: string;
      slug: string;
      current_version: number;
      open_count: number;
      resolved_count: number;
      annotations: ArtifactAnnotation[];
    }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/annotations?status=${status}`),
  createArtifactAnnotation: (
    spaceSlug: string,
    idOrSlug: string,
    input: { quote: string; prefix?: string; suffix?: string; body_markdown: string },
  ) =>
    request<{ message: Message }>(`/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/annotations`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  resolveArtifactAnnotation: (spaceSlug: string, idOrSlug: string, messageID: string, resolved: boolean) =>
    request<{ message: Message }>(
      `/api/v1/spaces/${spaceSlug}/artifacts/${encodeURIComponent(idOrSlug)}/annotations/${encodeURIComponent(messageID)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ resolved }),
      },
    ),
};

/** Computers the viewer may place Agents on: only the ones their own account owns. */
export function ownComputers(boot: BootstrapData): Computer[] {
  return boot.computers.filter((c) => c.owner_member_id === boot.current_member.id);
}

/** Short resume time of a paused Agent: "Resumes 15:52", with the date when it is not today. */
export function resumeLabel(iso?: string, now: Date = new Date()): string {
  if (!iso) return "Paused";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Paused";
  // The probe is due or running; a past time would read as stuck.
  if (d.getTime() <= now.getTime()) return "Resuming…";
  const sameDay = d.toDateString() === now.toDateString();
  const day = sameDay ? "" : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} `;
  return `Resumes ${day}${formatClock(iso)}`;
}

export function formatClock(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function formatTimestamp(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatShortTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return formatClock(iso);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function formatDay(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

/** Display names are letters, digits and underscores only. */
export function sanitizeDisplayName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
}

/** Live-typing variant: keeps a trailing hyphen so users can type "design-review". */
export function slugInput(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+/, "")
    .slice(0, 32);
}

export function nameInput(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]+/g, "").slice(0, 32);
}

export function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

/** Live-typing variant for channels: preserves single hyphens and underscores, e.g. "sumi_dev". */
export function channelSlugInput(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/[_-]{2,}/g, (m) => m[0])
    .replace(/^[_-]+/, "")
    .slice(0, 32);
}

export function channelSlugify(raw: string): string {
  return channelSlugInput(raw).replace(/[_-]+$/, "");
}
