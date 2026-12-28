package protocol

import "github.com/abcdlsj/sumi/internal/domain"

// Version is the protocol revision this build speaks; MinVersion is the oldest peer revision
// it still accepts. Additive features are negotiated through Capabilities instead of bumping
// Version, so mismatched desktop and server builds keep connecting.
const (
	Version    = 2
	MinVersion = 2
)

// Capabilities this build understands. A side only uses a feature when the peer advertised it.
const (
	// CapAgentActivity: the Server accepts agent_state.activity.
	CapAgentActivity = "agent_activity"
	// CapAgentWorkspace: the Computer serves read-only workspace_list and workspace_read requests.
	CapAgentWorkspace = "agent_workspace"
	// CapAgentMemory: the Computer honors scope="memory" on workspace_list and workspace_read requests.
	CapAgentMemory = "agent_memory"
	// CapHostExtensions: the Computer serves read-only extensions_discover requests for host Skills and MCP servers.
	CapHostExtensions = "host_extensions"
	// CapWorkspaceResolve: the Computer serves batch workspace_resolve existence checks.
	CapWorkspaceResolve = "workspace_resolve"
	// CapRaftImport: the Computer serves raft_discover and raft_migrate_agent requests.
	CapRaftImport = "raft_import"
	// CapAgentUsage: the Server accepts agent_usage frames with per-turn token counts.
	CapAgentUsage = "agent_usage"
	// CapAgentPaused: the Server accepts the paused runtime state with agent_state.resume_at.
	CapAgentPaused   = "agent_paused"
	CapScheduleCheck = "schedule_check"
)

// Supported lists every capability of this build, advertised in hello and hello_ack.
var Supported = []string{CapAgentActivity, CapAgentWorkspace, CapAgentMemory, CapHostExtensions, CapWorkspaceResolve, CapRaftImport, CapAgentUsage, CapAgentPaused, CapScheduleCheck}

// Has reports whether caps contains c.
func Has(caps []string, c string) bool {
	for _, x := range caps {
		if x == c {
			return true
		}
	}
	return false
}

// Compatible reports whether a peer speaking version v can connect.
func Compatible(v int) bool { return v >= MinVersion && v <= Version }

// Envelope is the single JSON frame shape exchanged on the Server <-> Computer WebSocket.
type Envelope struct {
	Type string `json:"type"`

	// Computer -> Server frames
	ScheduleCheckResult      *ScheduleCheckResultFrame      `json:"schedule_check_result,omitempty"`
	Hello                    *HelloFrame                    `json:"hello,omitempty"`
	Heartbeat                *HeartbeatFrame                `json:"heartbeat,omitempty"`
	AgentState               *AgentStateFrame               `json:"agent_state,omitempty"`
	AgentUsage               *AgentUsageFrame               `json:"agent_usage,omitempty"`
	WorkspaceListResult      *WorkspaceListResultFrame      `json:"workspace_list_result,omitempty"`
	WorkspaceReadResult      *WorkspaceReadResultFrame      `json:"workspace_read_result,omitempty"`
	WorkspaceResolveResult   *WorkspaceResolveResultFrame   `json:"workspace_resolve_result,omitempty"`
	ExtensionsDiscoverResult *ExtensionsDiscoverResultFrame `json:"extensions_discover_result,omitempty"`
	RaftDiscoverResult       *RaftDiscoverResultFrame       `json:"raft_discover_result,omitempty"`
	RaftMigrateAgentResult   *RaftMigrateAgentResultFrame   `json:"raft_migrate_agent_result,omitempty"`

	// Server -> Computer frames
	ScheduleCheck      *ScheduleCheckFrame      `json:"schedule_check,omitempty"`
	HelloAck           *HelloAckFrame           `json:"hello_ack,omitempty"`
	Wake               *WakeFrame               `json:"wake,omitempty"`
	AgentControl       *AgentControlFrame       `json:"agent_control,omitempty"`
	Shutdown           *ShutdownFrame           `json:"shutdown,omitempty"`
	WorkspaceList      *WorkspaceListFrame      `json:"workspace_list,omitempty"`
	WorkspaceRead      *WorkspaceReadFrame      `json:"workspace_read,omitempty"`
	WorkspaceResolve   *WorkspaceResolveFrame   `json:"workspace_resolve,omitempty"`
	ExtensionsDiscover *ExtensionsDiscoverFrame `json:"extensions_discover,omitempty"`
	RaftDiscover       *RaftDiscoverFrame       `json:"raft_discover,omitempty"`
	RaftMigrateAgent   *RaftMigrateAgentFrame   `json:"raft_migrate_agent,omitempty"`
}

const (
	TypeHello                    = "hello"
	TypeHelloAck                 = "hello_ack"
	TypeScheduleCheck            = "schedule_check"
	TypeScheduleCheckResult      = "schedule_check_result"
	TypeHeartbeat                = "heartbeat"
	TypeWake                     = "wake"
	TypeAgentState               = "agent_state"
	TypeAgentUsage               = "agent_usage"
	TypeAgentControl             = "agent_control"
	TypeShutdown                 = "shutdown"
	TypeWorkspaceList            = "workspace_list"
	TypeWorkspaceListResult      = "workspace_list_result"
	TypeWorkspaceRead            = "workspace_read"
	TypeWorkspaceReadResult      = "workspace_read_result"
	TypeWorkspaceResolve         = "workspace_resolve"
	TypeWorkspaceResolveResult   = "workspace_resolve_result"
	TypeExtensionsDiscover       = "extensions_discover"
	TypeExtensionsDiscoverResult = "extensions_discover_result"
	TypeRaftDiscover             = "raft_discover"
	TypeRaftDiscoverResult       = "raft_discover_result"
	TypeRaftMigrateAgent         = "raft_migrate_agent"
	TypeRaftMigrateAgentResult   = "raft_migrate_agent_result"
)

// Checks refer only to locally registered programs. No server-provided commands.
type ScheduleCheckFrame struct {
	RequestID     string `json:"request_id"`
	AgentMemberID string `json:"agent_member_id"`
	ScheduleID    string `json:"schedule_id"`
}
type ScheduleCheckResultFrame struct {
	RequestID string `json:"request_id"`
	Status    string `json:"status"`
}

const (
	CheckUnchanged = "unchanged"
	CheckChanged   = "changed"
	CheckFailed    = "failed"
	CheckTimeout   = "timeout"
)

type HelloFrame struct {
	ProtocolVersion int    `json:"protocol_version"`
	DaemonSessionID string `json:"daemon_session_id"`
	DaemonVersion   string `json:"daemon_version"`
	Hostname        string `json:"hostname"`
	OS              string `json:"os"`
	// ACPProviders lists ACP providers whose commands resolve on the Computer's PATH.
	ACPProviders []string                `json:"acp_providers"`
	Capabilities []string                `json:"capabilities,omitempty"`
	Metrics      *domain.ComputerMetrics `json:"metrics,omitempty"`
}

type HelloAckFrame struct {
	ProtocolVersion int                 `json:"protocol_version"`
	ComputerID      string              `json:"computer_id"`
	Agents          []AssignedAgentSpec `json:"agents"`
	Capabilities    []string            `json:"capabilities,omitempty"`
}

type AssignedAgentSpec struct {
	MemberID    string            `json:"member_id"`
	SpaceID     string            `json:"space_id"`
	DisplayName string            `json:"display_name"`
	RoleText    string            `json:"role_text"`
	DriverKind  domain.DriverKind `json:"driver_kind"`
	// DriverConfig is the full config including api_key; it is only sent to the hosting Computer.
	DriverConfig domain.DriverConfig `json:"driver_config"`
}

type HeartbeatFrame struct {
	DaemonSessionID string                  `json:"daemon_session_id"`
	Metrics         *domain.ComputerMetrics `json:"metrics,omitempty"`
}

type WakeFrame struct {
	AgentMemberID  string `json:"agent_member_id"`
	ConversationID string `json:"conversation_id"`
	Reason         string `json:"reason"`
}

type AgentStateFrame struct {
	DaemonSessionID     string              `json:"daemon_session_id"`
	AgentMemberID       string              `json:"agent_member_id"`
	RuntimeState        domain.RuntimeState `json:"runtime_state"`
	RuntimeModel        string              `json:"runtime_model,omitempty"`
	FocusConversationID string              `json:"focus_conversation_id,omitempty"`
	ErrorCode           string              `json:"error_code,omitempty"`
	ErrorDetail         string              `json:"error_detail,omitempty"`
	// ResumeAt (RFC3339) accompanies the paused state with when the Agent retries on its own.
	ResumeAt string `json:"resume_at,omitempty"`
	// Activity accompanies working states with the running tool kind or a stall warning.
	Activity *domain.AgentActivity `json:"activity,omitempty"`
}

// AgentUsageFrame reports the token usage of one finished turn, summed across every model
// request in it. InputTokens includes CachedInputTokens, which includes CacheWriteInputTokens.
type AgentUsageFrame struct {
	DaemonSessionID       string `json:"daemon_session_id"`
	AgentMemberID         string `json:"agent_member_id"`
	TurnID                string `json:"turn_id"`
	ConversationID        string `json:"conversation_id,omitempty"`
	Model                 string `json:"model,omitempty"`
	InputTokens           int64  `json:"input_tokens"`
	CachedInputTokens     int64  `json:"cached_input_tokens"`
	CacheWriteInputTokens int64  `json:"cache_write_input_tokens,omitempty"`
	OutputTokens          int64  `json:"output_tokens"`
	ToolCalls             int    `json:"tool_calls,omitempty"`
	DurationMs            int64  `json:"duration_ms,omitempty"`
	// Outcome is "completed", "failed" or "stopped".
	Outcome string `json:"outcome"`
	EndedAt string `json:"ended_at"`
}

type AgentControlFrame struct {
	AgentMemberID string             `json:"agent_member_id"`
	Action        string             `json:"action"` // "provision" | "restart" | "reset_session" | "reset_memory" | "stop_turn" | "retire"
	Spec          *AssignedAgentSpec `json:"spec,omitempty"`
}

type ShutdownFrame struct {
	Reason string `json:"reason"`
}

type WorkspaceListFrame struct {
	RequestID     string                `json:"request_id"`
	AgentMemberID string                `json:"agent_member_id"`
	Scope         domain.WorkspaceScope `json:"scope,omitempty"`
	Path          string                `json:"path"`
	IncludeHidden bool                  `json:"include_hidden,omitempty"`
}

type WorkspaceListResultFrame struct {
	RequestID string                   `json:"request_id"`
	Listing   *domain.WorkspaceListing `json:"listing,omitempty"`
	ErrorCode string                   `json:"error_code,omitempty"`
	Error     string                   `json:"error,omitempty"`
}

type WorkspaceReadFrame struct {
	RequestID     string                `json:"request_id"`
	AgentMemberID string                `json:"agent_member_id"`
	Scope         domain.WorkspaceScope `json:"scope,omitempty"`
	Path          string                `json:"path"`
}

type WorkspaceReadResultFrame struct {
	RequestID string                       `json:"request_id"`
	File      *domain.WorkspaceFileContent `json:"file,omitempty"`
	ErrorCode string                       `json:"error_code,omitempty"`
	Error     string                       `json:"error,omitempty"`
}

type WorkspaceResolveFrame struct {
	RequestID     string   `json:"request_id"`
	AgentMemberID string   `json:"agent_member_id"`
	Paths         []string `json:"paths"`
	LocalDirs     []string `json:"local_dirs,omitempty"`
	AllowLocal    bool     `json:"allow_local,omitempty"`
}

type WorkspaceResolveResultFrame struct {
	RequestID string                     `json:"request_id"`
	Results   []domain.ResolvedAgentFile `json:"results,omitempty"`
	ErrorCode string                     `json:"error_code,omitempty"`
	Error     string                     `json:"error,omitempty"`
}

type ExtensionsDiscoverFrame struct {
	RequestID string `json:"request_id"`
}

type ExtensionsDiscoverResultFrame struct {
	RequestID string                        `json:"request_id"`
	Catalog   *domain.HostExtensionsCatalog `json:"catalog,omitempty"`
	ErrorCode string                        `json:"error_code,omitempty"`
	Error     string                        `json:"error,omitempty"`
}

type RaftDiscoverFrame struct {
	RequestID string `json:"request_id"`
	RaftHome  string `json:"raft_home,omitempty"`
}

type RaftDiscoverResultFrame struct {
	RequestID string                     `json:"request_id"`
	Result    *domain.RaftDiscoverResult `json:"result,omitempty"`
	ErrorCode string                     `json:"error_code,omitempty"`
	Error     string                     `json:"error,omitempty"`
}

type RaftMigrateAgentFrame struct {
	RequestID     string `json:"request_id"`
	RaftHome      string `json:"raft_home,omitempty"`
	SourceDir     string `json:"source_dir"`
	TargetAgentID string `json:"target_agent_id"`
}

type RaftMigrateAgentResultFrame struct {
	RequestID string                         `json:"request_id"`
	Result    *domain.RaftMigrateAgentResult `json:"result,omitempty"`
	ErrorCode string                         `json:"error_code,omitempty"`
	Error     string                         `json:"error,omitempty"`
}
