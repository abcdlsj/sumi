package domain

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode"
)

type MemberKind string

const (
	MemberKindHuman MemberKind = "human"
	MemberKindAgent MemberKind = "agent"
)

type AccessLevel string

const (
	AccessOwner  AccessLevel = "owner"
	AccessAdmin  AccessLevel = "admin"
	AccessMember AccessLevel = "member"
)

type Permission string

const (
	PermAgentCreate          Permission = "agent.create"
	PermChannelCreate        Permission = "channel.create"
	PermChannelManageMembers Permission = "channel.manage_members"
)

type DriverKind string

const (
	DriverACP     DriverKind = "acp"
	DriverBuiltin DriverKind = "builtin"
)

type RuntimeState string

const (
	RuntimeIdle    RuntimeState = "idle"
	RuntimeWorking RuntimeState = "working"
	RuntimeOffline RuntimeState = "offline"
	RuntimeError   RuntimeState = "error"
	// RuntimePaused means the provider quota is used up and the Agent resumes on its own at ResumeAt.
	RuntimePaused RuntimeState = "paused"
)

type ConversationKind string

const (
	ConversationPublic   ConversationKind = "public"
	ConversationPrivate  ConversationKind = "private"
	ConversationDM       ConversationKind = "dm"
	ConversationThread   ConversationKind = "thread"
	ConversationTask     ConversationKind = "task"
	ConversationArtifact ConversationKind = "artifact"
)

type MessageKind string

const (
	MessageKindText   MessageKind = "text"
	MessageKindAction MessageKind = "action"
	MessageKindSystem MessageKind = "system"
)

type ActionKind string

const (
	ActionChannelCreated      ActionKind = "channel_created"
	ActionChannelRenamed      ActionKind = "channel_renamed"
	ActionChannelArchived     ActionKind = "channel_archived"
	ActionChannelUnarchived   ActionKind = "channel_unarchived"
	ActionChannelMemberJoined ActionKind = "channel_member_joined"
	ActionAgentCreated        ActionKind = "agent_created"
	ActionTaskEvent           ActionKind = "task_event"
	ActionActionCard          ActionKind = "action_card"
	ActionWakePaused          ActionKind = "wake_paused"
	ActionScheduleFired       ActionKind = "schedule_fired"
	ActionTaskReminder        ActionKind = "task_reminder"
	ActionArtifactRef         ActionKind = "artifact_ref"
	ActionArtifactAnnotation  ActionKind = "artifact_annotation"
	ActionMeeting             ActionKind = "meeting"
	ActionMeetingEnded        ActionKind = "meeting_ended"
)

type ActionCardType string

const (
	ActionCardAgentCreate ActionCardType = "agent.create"
)

type ActionCardStatus string

const (
	ActionCardPending   ActionCardStatus = "pending"
	ActionCardExecuted  ActionCardStatus = "executed"
	ActionCardDismissed ActionCardStatus = "dismissed"
)

// ActionCardPayload is the generic envelope stored in payload_json for action_kind="action_card" messages.
// Type-specific inputs and outcomes live in Params and Result so future card types need no schema changes.
type ActionCardPayload struct {
	Version            int              `json:"version"`
	CardType           ActionCardType   `json:"card_type"`
	Status             ActionCardStatus `json:"status"`
	Title              string           `json:"title"`
	Description        string           `json:"description,omitempty"`
	Params             json.RawMessage  `json:"params,omitempty"`
	Result             json.RawMessage  `json:"result,omitempty"`
	ExecutedByMemberID string           `json:"executed_by_member_id,omitempty"`
	ExecutedByName     string           `json:"executed_by_name,omitempty"`
	ExecutedAt         *time.Time       `json:"executed_at,omitempty"`
}

type AgentCreateCardParams struct {
	DisplayName  string           `json:"display_name,omitempty"`
	RoleText     string           `json:"role_text,omitempty"`
	ComputerID   string           `json:"computer_id,omitempty"`
	DriverKind   DriverKind       `json:"driver_kind,omitempty"`
	DriverConfig DriverConfigView `json:"driver_config,omitempty"`
}

type AgentCreateCardResult struct {
	AgentID     string `json:"agent_id"`
	DisplayName string `json:"display_name"`
}

type TaskStatus string

const (
	TaskTodo       TaskStatus = "todo"
	TaskInProgress TaskStatus = "in_progress"
	TaskInReview   TaskStatus = "in_review"
	TaskDone       TaskStatus = "done"
	TaskClosed     TaskStatus = "closed"
)

// IsTerminal reports whether a task status suppresses automatic following-based wakes.
func (s TaskStatus) IsTerminal() bool {
	return s == TaskDone || s == TaskClosed
}

type NotifyLevel string

const (
	NotifyAll      NotifyLevel = "all"
	NotifyMentions NotifyLevel = "mentions"
	NotifyMute     NotifyLevel = "mute"
)

type User struct {
	ID              string    `json:"id"`
	EmailNormalized string    `json:"email"`
	DisplayName     string    `json:"display_name"`
	CreatedAt       time.Time `json:"created_at"`
}

type Space struct {
	ID             string    `json:"id"`
	Slug           string    `json:"slug"`
	Name           string    `json:"name"`
	Accent         string    `json:"accent"`
	OwnerMemberID  string    `json:"owner_member_id"`
	EventSeq       int64     `json:"event_seq"`
	CreatedAt      time.Time `json:"created_at"`
	HasUnread      bool      `json:"has_unread,omitempty"`
	NeedsAttention bool      `json:"needs_attention,omitempty"`
}

type Member struct {
	ID          string       `json:"id"`
	SpaceID     string       `json:"space_id"`
	Kind        MemberKind   `json:"kind"`
	DisplayName string       `json:"display_name"`
	AccessLevel AccessLevel  `json:"access_level"`
	Permissions []Permission `json:"permissions,omitempty"`
	Agent       *AgentInfo   `json:"agent,omitempty"`
	NotifyLevel NotifyLevel  `json:"notify_level,omitempty"`
	CreatedAt   time.Time    `json:"created_at"`
	RetiredAt   *time.Time   `json:"retired_at,omitempty"`
}

// RetiredMember carries the immutable identity snapshot of a retired Space member
// so historical messages, threads, tasks, and artifacts keep their original avatar
// and render as retired without polluting the active member roster.
type RetiredMember struct {
	ID          string     `json:"id"`
	Kind        MemberKind `json:"kind"`
	DisplayName string     `json:"display_name"`
	RoleText    string     `json:"role_text,omitempty"`
	AvatarSeed  string     `json:"avatar_seed,omitempty"`
	RetiredAt   time.Time  `json:"retired_at"`
}

type AgentInfo struct {
	ComputerID          string           `json:"computer_id,omitempty"`
	RoleText            string           `json:"role_text"`
	AvatarSeed          string           `json:"avatar_seed,omitempty"`
	DriverKind          DriverKind       `json:"driver_kind"`
	DriverConfig        DriverConfigView `json:"driver_config"`
	RuntimeState        RuntimeState     `json:"runtime_state"`
	RuntimeModel        string           `json:"runtime_model,omitempty"`
	FocusConversationID string           `json:"focus_conversation_id,omitempty"`
	LastErrorCode       string           `json:"last_error_code,omitempty"`
	LastErrorDetail     string           `json:"last_error_detail,omitempty"`
	// ResumeAt is when a paused Agent retries on its own; set only while paused.
	ResumeAt              *time.Time `json:"resume_at,omitempty"`
	RuntimeStateUpdatedAt *time.Time `json:"runtime_state_updated_at,omitempty"`
	// Activity is ephemeral in-turn progress, only present while working; never persisted.
	Activity *AgentActivity `json:"activity,omitempty"`
}

// AgentActivityStep is one bounded, ephemeral tool step within the Agent's active turn.
type AgentActivityStep struct {
	ID         string `json:"id,omitempty"`
	Tool       string `json:"tool"`
	Input      string `json:"input,omitempty"`
	Output     string `json:"output,omitempty"`
	Error      string `json:"error,omitempty"`
	Status     string `json:"status"`
	StartedAt  string `json:"started_at,omitempty"`
	DurationMs int64  `json:"duration_ms,omitempty"`
}

// AgentActivity names the tool kind an Agent is running, retry context when retrying after a
// failed turn, stall duration when silent, and bounded ephemeral tool steps for the active turn.
type AgentActivity struct {
	Tool           string              `json:"tool,omitempty"`
	StalledSeconds int64               `json:"stalled_seconds,omitempty"`
	RetryAttempt   int                 `json:"retry_attempt,omitempty"`
	RetryMax       int                 `json:"retry_max,omitempty"`
	RetryReason    string              `json:"retry_reason,omitempty"`
	Steps          []AgentActivityStep `json:"steps,omitempty"`
}

const (
	maxActivityToolRunes   = 64
	maxActivityInputRunes  = 180
	maxActivityOutputRunes = 2048
	maxActivityErrorRunes  = 180
	maxActivitySteps       = 24
)

// SanitizeActivity bounds an activity reported by a Computer to safe, short display fields.
func SanitizeActivity(a *AgentActivity) *AgentActivity {
	if a == nil {
		return nil
	}
	tool := sanitizeActivityTool(a.Tool)
	retryAttempt := max(a.RetryAttempt, 0)
	retryMax := 0
	retryReason := ""
	if retryAttempt > 0 {
		retryMax = max(a.RetryMax, 0)
		retryReason = BoundErrorDetail(a.RetryReason)
	}
	steps := sanitizeActivitySteps(a.Steps)
	out := &AgentActivity{
		Tool:           tool,
		StalledSeconds: max(a.StalledSeconds, 0),
		RetryAttempt:   retryAttempt,
		RetryMax:       retryMax,
		RetryReason:    retryReason,
		Steps:          steps,
	}
	if out.Tool == "" && out.StalledSeconds == 0 && out.RetryAttempt == 0 && len(out.Steps) == 0 {
		return nil
	}
	return out
}

func sanitizeActivitySteps(raw []AgentActivityStep) []AgentActivityStep {
	if len(raw) == 0 {
		return nil
	}
	if len(raw) > maxActivitySteps {
		raw = raw[len(raw)-maxActivitySteps:]
	}
	out := make([]AgentActivityStep, 0, len(raw))
	for _, s := range raw {
		tool := sanitizeActivityTool(s.Tool)
		if tool == "" {
			continue
		}
		status := s.Status
		switch status {
		case "running", "done", "error":
		default:
			status = "done"
		}
		startedAt := strings.TrimSpace(s.StartedAt)
		if len(startedAt) > 40 {
			startedAt = startedAt[:40]
		}
		id := strings.TrimSpace(s.ID)
		if len(id) > 64 {
			id = id[:64]
		}
		out = append(out, AgentActivityStep{
			ID:         id,
			Tool:       tool,
			Input:      sanitizeActivityLine(s.Input, maxActivityInputRunes),
			Output:     sanitizeActivityMultilineTail(s.Output, maxActivityOutputRunes),
			Error:      sanitizeActivityLine(s.Error, maxActivityErrorRunes),
			Status:     status,
			StartedAt:  startedAt,
			DurationMs: max(s.DurationMs, 0),
		})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func sanitizeActivityLine(raw string, maxRunes int) string {
	var b strings.Builder
	inSpace := true
	for _, r := range raw {
		switch {
		case unicode.IsSpace(r):
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
		case unicode.IsControl(r):
		default:
			b.WriteRune(r)
			inSpace = false
		}
	}
	cleaned := strings.TrimSpace(b.String())
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	return strings.TrimRight(string(runes[:maxRunes-1]), " ") + "…"
}

func sanitizeActivityMultilineTail(raw string, maxRunes int) string {
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r == '\n' || r == '\t':
			b.WriteRune(r)
		case r == '\r':
		case unicode.IsControl(r):
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(b.String())
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	return "…" + string(runes[len(runes)-(maxRunes-1):])
}

func sanitizeActivityTool(raw string) string {
	var b strings.Builder
	inSpace := true
	for _, r := range raw {
		switch {
		case unicode.IsSpace(r):
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
		case unicode.IsControl(r):
			// Drop non-whitespace control characters.
		default:
			b.WriteRune(r)
			inSpace = false
		}
	}
	cleaned := strings.TrimSpace(b.String())
	runes := []rune(cleaned)
	if len(runes) <= maxActivityToolRunes {
		return cleaned
	}
	return strings.TrimRight(string(runes[:maxActivityToolRunes-1]), " ") + "…"
}

type ComputerMetrics struct {
	CPUCount    int     `json:"cpu_count,omitempty"`
	Load1       float64 `json:"load1,omitempty"`
	MemTotalMB  uint64  `json:"mem_total_mb,omitempty"`
	MemUsedMB   uint64  `json:"mem_used_mb,omitempty"`
	DiskFreeGB  uint64  `json:"disk_free_gb,omitempty"`
	DiskTotalGB uint64  `json:"disk_total_gb,omitempty"`
	UpdatedAt   string  `json:"updated_at,omitempty"`
}

type Computer struct {
	ID string `json:"id"`
	// OwnerUserID is never sent to browsers; OwnerMemberID is the owner's member id in the viewing Space.
	OwnerUserID      string           `json:"-"`
	OwnerMemberID    string           `json:"owner_member_id,omitempty"`
	Name             string           `json:"name"`
	Hostname         string           `json:"hostname"`
	OS               string           `json:"os"`
	ConnectionStatus string           `json:"connection_status"`
	DaemonVersion    string           `json:"daemon_version,omitempty"`
	ACPProviders     []string         `json:"acp_providers"`
	Metrics          *ComputerMetrics `json:"metrics,omitempty"`
	LastSeenAt       *time.Time       `json:"last_seen_at,omitempty"`
	CreatedAt        time.Time        `json:"created_at"`
}

type Conversation struct {
	ID                   string           `json:"id"`
	SpaceID              string           `json:"space_id"`
	Kind                 ConversationKind `json:"kind"`
	Slug                 string           `json:"slug,omitempty"`
	PreviousSlug         string           `json:"previous_slug,omitempty"`
	Topic                string           `json:"topic,omitempty"`
	ParentConversationID string           `json:"parent_conversation_id,omitempty"`
	RootMessageID        string           `json:"root_message_id,omitempty"`
	TaskID               string           `json:"task_id,omitempty"`
	ArtifactID           string           `json:"artifact_id,omitempty"`
	NextSeq              int64            `json:"next_seq"`
	CreatedAt            time.Time        `json:"created_at"`
	ArchivedAt           *time.Time       `json:"archived_at,omitempty"`
	// Viewer-specific attention projections (optional, populated for list/read responses).
	ReadSeq         int64        `json:"read_seq"`
	UnreadCount     int64        `json:"unread_count"`
	MentionCount    int64        `json:"mention_count"`
	NotifyLevel     NotifyLevel  `json:"notify_level,omitempty"`
	Following       bool         `json:"following"`
	Pinned          bool         `json:"pinned,omitempty"`
	PeerMemberID    string       `json:"peer_member_id,omitempty"`
	PeerDisplayName string       `json:"peer_display_name,omitempty"`
	PeerKind        MemberKind   `json:"peer_kind,omitempty"`
	PeerRuntime     RuntimeState `json:"peer_runtime_state,omitempty"`
	// Target and ParentTarget are CLI addresses, set on Agent-facing listings only.
	Target       string `json:"target,omitempty"`
	ParentTarget string `json:"parent_target,omitempty"`
}

type Attachment struct {
	ID               string    `json:"id"`
	Index            int       `json:"index,omitempty"`
	SpaceID          string    `json:"space_id"`
	UploaderMemberID string    `json:"uploader_member_id"`
	Name             string    `json:"name"`
	MediaType        string    `json:"media_type"`
	SizeBytes        int64     `json:"size_bytes"`
	MessageID        string    `json:"message_id,omitempty"`
	CreatedAt        time.Time `json:"created_at"`
}

type ReactionGroup struct {
	Emoji     string   `json:"emoji"`
	Count     int      `json:"count"`
	MemberIDs []string `json:"member_ids"`
	Reacted   bool     `json:"reacted"`
}

type Message struct {
	ID               string               `json:"id"`
	SpaceID          string               `json:"space_id"`
	ConversationID   string               `json:"conversation_id"`
	Seq              int64                `json:"seq"`
	AuthorMemberID   string               `json:"author_member_id"`
	AuthorName       string               `json:"author_display_name,omitempty"`
	AuthorKind       MemberKind           `json:"author_kind,omitempty"`
	Kind             MessageKind          `json:"kind"`
	BodyMarkdown     string               `json:"body_markdown"`
	ActionKind       ActionKind           `json:"action_kind,omitempty"`
	PayloadJSON      string               `json:"payload_json,omitempty"`
	MentionAll       bool                 `json:"mention_all,omitempty"`
	MentionMemberIDs []string             `json:"mention_member_ids,omitempty"`
	ReplyCount       int64                `json:"reply_count,omitempty"`
	ThreadConvID     string               `json:"thread_conversation_id,omitempty"`
	LastReplyAt      *time.Time           `json:"last_reply_at,omitempty"`
	LatestReplies    []ThreadReplyPreview `json:"latest_replies,omitempty"`
	AttachedTasks    []Task               `json:"attached_tasks,omitempty"`
	Attachments      []Attachment         `json:"attachments,omitempty"`
	Reactions        []ReactionGroup      `json:"reactions,omitempty"`
	Refs             []MessageRef         `json:"refs,omitempty"`
	CreatedAt        time.Time            `json:"created_at"`
	EditedAt         *time.Time           `json:"edited_at,omitempty"`
	DeletedAt        *time.Time           `json:"deleted_at,omitempty"`
}

// MessageRefKind names what a structured message reference points at.
type MessageRefKind string

const (
	MessageRefMessage  MessageRefKind = "message"
	MessageRefTask     MessageRefKind = "task"
	MessageRefArtifact MessageRefKind = "artifact"
)

// MaxRefsPerMessage bounds the references one message may carry.
const MaxRefsPerMessage = 8

// MessageRef is a reference shown above a message body. ID is the stable target id; the
// remaining fields are a display snapshot refreshed when messages are read.
type MessageRef struct {
	Kind MessageRefKind `json:"kind"`
	ID   string         `json:"id"`
	// Message refs: the referenced message's conversation, seq, author, and first line.
	ConversationID string     `json:"conversation_id,omitempty"`
	Seq            int64      `json:"seq,omitempty"`
	AuthorMemberID string     `json:"author_member_id,omitempty"`
	AuthorName     string     `json:"author_display_name,omitempty"`
	AuthorKind     MemberKind `json:"author_kind,omitempty"`
	Excerpt        string     `json:"excerpt,omitempty"`
	// Task refs.
	Number int64      `json:"number,omitempty"`
	Status TaskStatus `json:"status,omitempty"`
	// Task and artifact refs.
	Title string `json:"title,omitempty"`
	// Artifact refs.
	Slug    string `json:"slug,omitempty"`
	Version int64  `json:"version,omitempty"`
	// Missing is set when the target was deleted or is no longer visible to the reader.
	Missing bool `json:"missing,omitempty"`
}

// ThreadReplyPreview is the one-line excerpt of a thread reply that rides along
// with its root message, so a channel row can show what the thread says.
// ReplyCount stays authoritative; this is the newest few, display only.
type ThreadReplyPreview struct {
	MessageID  string     `json:"message_id"`
	Seq        int64      `json:"seq"`
	AuthorID   string     `json:"author_member_id"`
	AuthorName string     `json:"author_display_name,omitempty"`
	AuthorKind MemberKind `json:"author_kind,omitempty"`
	Preview    string     `json:"preview"`
	CreatedAt  time.Time  `json:"created_at"`
}

// ChannelThread summarizes a thread conversation inside a channel or DM for the
// channel Threads switcher, including the viewer's unread / following / done state.
type ChannelThread struct {
	ThreadConvID     string    `json:"thread_conversation_id"`
	RootMessageID    string    `json:"root_message_id"`
	RootAuthorID     string    `json:"root_author_id"`
	RootAuthorName   string    `json:"root_author_name,omitempty"`
	RootPreview      string    `json:"root_preview"`
	ReplyCount       int64     `json:"reply_count"`
	LatestSeq        int64     `json:"latest_seq"`
	ReadSeq          int64     `json:"read_seq"`
	DoneSeq          int64     `json:"done_seq"`
	UnreadCount      int64     `json:"unread_count"`
	Following        bool      `json:"following"`
	Done             bool      `json:"done"`
	Active           bool      `json:"active"`
	LastReplyAt      time.Time `json:"last_reply_at"`
	LastReplyAuthor  string    `json:"last_reply_author,omitempty"`
	LastReplyPreview string    `json:"last_reply_preview,omitempty"`
}

type Task struct {
	ID               string     `json:"id"`
	SpaceID          string     `json:"space_id"`
	Number           int64      `json:"number"`
	ChannelID        string     `json:"channel_id"`
	ChannelSlug      string     `json:"channel_slug,omitempty"`
	SourceMessageID  string     `json:"source_message_id,omitempty"`
	ConversationID   string     `json:"conversation_id,omitempty"`
	Title            string     `json:"title"`
	Description      string     `json:"description"`
	Status           TaskStatus `json:"status"`
	CreatorMemberID  string     `json:"creator_member_id"`
	AssigneeMemberID string     `json:"assignee_member_id,omitempty"`
	AssigneeName     string     `json:"assignee_display_name,omitempty"`
	AssigneeKind     MemberKind `json:"assignee_kind,omitempty"`
	Revision         int64      `json:"revision"`
	MessageCount     int64      `json:"message_count"`
	UnreadCount      int64      `json:"unread_count,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
	UpdatedAt        time.Time  `json:"updated_at"`
}

type Artifact struct {
	ID                string     `json:"id"`
	SpaceID           string     `json:"space_id"`
	Slug              string     `json:"slug"`
	Title             string     `json:"title"`
	Summary           string     `json:"summary"`
	ChannelID         string     `json:"channel_id,omitempty"`
	ChannelSlug       string     `json:"channel_slug,omitempty"`
	ConversationID    string     `json:"conversation_id,omitempty"`
	Pinned            bool       `json:"pinned"`
	CurrentVersion    int64      `json:"current_version"`
	BodyMarkdown      string     `json:"body_markdown,omitempty"`
	CreatorMemberID   string     `json:"creator_member_id"`
	CreatorName       string     `json:"creator_display_name,omitempty"`
	CreatorKind       MemberKind `json:"creator_kind,omitempty"`
	UpdatedByMemberID string     `json:"updated_by_member_id"`
	UpdatedByName     string     `json:"updated_by_display_name,omitempty"`
	UpdatedByKind     MemberKind `json:"updated_by_kind,omitempty"`
	DeletedAt         *time.Time `json:"deleted_at,omitempty"`
	DeletedByMemberID string     `json:"deleted_by_member_id,omitempty"`
	DeletedByName     string     `json:"deleted_by_display_name,omitempty"`
	DeletedByKind     MemberKind `json:"deleted_by_kind,omitempty"`
	MessageCount      int64      `json:"message_count"`
	UnreadCount       int64      `json:"unread_count,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
	UpdatedAt         time.Time  `json:"updated_at"`
}

type ArtifactRevision struct {
	ID             string     `json:"id"`
	ArtifactID     string     `json:"artifact_id"`
	Version        int64      `json:"version"`
	Title          string     `json:"title"`
	Summary        string     `json:"summary"`
	BodyMarkdown   string     `json:"body_markdown"`
	ChangeNote     string     `json:"change_note,omitempty"`
	AuthorMemberID string     `json:"author_member_id"`
	AuthorName     string     `json:"author_display_name,omitempty"`
	AuthorKind     MemberKind `json:"author_kind,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
}

type MeetingStatus string

const (
	MeetingRecording MeetingStatus = "recording"
	MeetingDone      MeetingStatus = "done"
)

// MeetingSource names the capture channel a transcript segment came from.
type MeetingSource string

const (
	MeetingSourceMic    MeetingSource = "mic"
	MeetingSourceSystem MeetingSource = "system"
)

// Meeting capture modes: microphone only (in-room) or microphone plus system audio (online call).
const (
	MeetingCaptureMic       = "mic"
	MeetingCaptureMicSystem = "mic+system"
)

type Meeting struct {
	ID                string        `json:"id"`
	SpaceID           string        `json:"space_id"`
	ChannelID         string        `json:"channel_id"`
	ConversationID    string        `json:"conversation_id"`
	CardMessageID     string        `json:"card_message_id"`
	Title             string        `json:"title"`
	StartedByMemberID string        `json:"started_by_member_id"`
	StartedByName     string        `json:"started_by_display_name,omitempty"`
	AgentMemberID     string        `json:"agent_member_id,omitempty"`
	AgentName         string        `json:"agent_display_name,omitempty"`
	Capture           string        `json:"capture"`
	Timezone          string        `json:"timezone"`
	Status            MeetingStatus `json:"status"`
	SegmentCount      int64         `json:"segment_count"`
	ArtifactID        string        `json:"artifact_id,omitempty"`
	ArtifactSlug      string        `json:"artifact_slug,omitempty"`
	StartedAt         time.Time     `json:"started_at"`
	EndedAt           *time.Time    `json:"ended_at,omitempty"`
}

type MeetingSegment struct {
	Seq     int64         `json:"seq"`
	Source  MeetingSource `json:"source"`
	Speaker string        `json:"speaker,omitempty"`
	StartMS int64         `json:"start_ms"`
	EndMS   int64         `json:"end_ms"`
	Text    string        `json:"text"`
}

// MeetingCardPayload is stored in payload_json for action_kind="meeting" messages and
// rewritten when the meeting ends so the card reflects the final state.
type MeetingCardPayload struct {
	MeetingID    string        `json:"meeting_id"`
	ThreadConvID string        `json:"thread_conversation_id"`
	Title        string        `json:"title"`
	Status       MeetingStatus `json:"status"`
	AgentName    string        `json:"agent_display_name,omitempty"`
	SegmentCount int64         `json:"segment_count,omitempty"`
	DurationMS   int64         `json:"duration_ms,omitempty"`
	ArtifactID   string        `json:"artifact_id,omitempty"`
	ArtifactSlug string        `json:"artifact_slug,omitempty"`
}

// ArtifactRefPayload is stored in payload_json for action_kind="artifact_ref" messages.
type ArtifactRefPayload struct {
	ArtifactID  string `json:"artifact_id"`
	Slug        string `json:"slug"`
	Title       string `json:"title"`
	Summary     string `json:"summary,omitempty"`
	Version     int64  `json:"version"`
	ChannelSlug string `json:"channel_slug,omitempty"`
	Pinned      bool   `json:"pinned,omitempty"`
}

// ArtifactEdit represents a single search-and-replace patch applied to an artifact body.
type ArtifactEdit struct {
	OldText    string `json:"old_text"`
	NewText    string `json:"new_text"`
	ReplaceAll bool   `json:"replace_all,omitempty"`
}

// ArtifactAnnotationPayload is stored in payload_json for action_kind="artifact_annotation" messages.
type ArtifactAnnotationPayload struct {
	Quote              string     `json:"quote"`
	Prefix             string     `json:"prefix,omitempty"`
	Suffix             string     `json:"suffix,omitempty"`
	Version            int64      `json:"version"`
	Resolved           bool       `json:"resolved,omitempty"`
	ResolvedByMemberID string     `json:"resolved_by_member_id,omitempty"`
	ResolvedByName     string     `json:"resolved_by_name,omitempty"`
	ResolvedAt         *time.Time `json:"resolved_at,omitempty"`
}

// ArtifactAnnotation is a structured view of an inline annotation message on an artifact.
type ArtifactAnnotation struct {
	MessageID  string                    `json:"message_id"`
	Seq        int64                     `json:"seq"`
	AuthorID   string                    `json:"author_member_id"`
	AuthorName string                    `json:"author_display_name,omitempty"`
	AuthorKind MemberKind                `json:"author_kind,omitempty"`
	Body       string                    `json:"body_markdown"`
	CreatedAt  time.Time                 `json:"created_at"`
	Annotation ArtifactAnnotationPayload `json:"annotation"`
	Anchored   bool                      `json:"anchored"`
}

type ConversationState struct {
	ConversationID string      `json:"conversation_id"`
	MemberID       string      `json:"member_id"`
	ReadSeq        int64       `json:"read_seq"`
	NotifyLevel    NotifyLevel `json:"notify_level"`
	Following      bool        `json:"following"`
	DoneSeq        int64       `json:"done_seq"`
	UpdatedAt      time.Time   `json:"updated_at"`
}

type InboxItem struct {
	ConversationID   string           `json:"conversation_id"`
	Target           string           `json:"target"`
	Kind             ConversationKind `json:"kind"`
	Title            string           `json:"title"`
	ParentSlug       string           `json:"parent_slug,omitempty"`
	TaskNumber       int64            `json:"task_number,omitempty"`
	TaskID           string           `json:"task_id,omitempty"`
	TaskStatus       TaskStatus       `json:"task_status,omitempty"`
	TaskAssigneeID   string           `json:"task_assignee_id,omitempty"`
	TaskAssigneeName string           `json:"task_assignee_name,omitempty"`
	ArtifactID       string           `json:"artifact_id,omitempty"`
	ArtifactSlug     string           `json:"artifact_slug,omitempty"`
	UnreadCount      int64            `json:"unread_count"`
	MentionCount     int64            `json:"mention_count"`
	NeedsAttention   bool             `json:"needs_attention"`
	Reason           string           `json:"reason"`
	LatestSeq        int64            `json:"latest_seq"`
	LatestAuthorName string           `json:"latest_author_name,omitempty"`
	LatestPreview    string           `json:"latest_preview,omitempty"`
	LatestAt         time.Time        `json:"latest_at"`
	Following        bool             `json:"following"`
	NotifyLevel      NotifyLevel      `json:"notify_level"`
	FirstVisit       bool             `json:"first_visit,omitempty"`
}

// TaskSummary is a compact snapshot of the Task owning a task conversation,
// attached to read/send responses so agents always see live task status and assignee.
type TaskSummary struct {
	ID               string     `json:"id"`
	Number           int64      `json:"number"`
	Title            string     `json:"title"`
	Status           TaskStatus `json:"status"`
	AssigneeMemberID string     `json:"assignee_member_id,omitempty"`
	AssigneeName     string     `json:"assignee_name,omitempty"`
	Revision         int64      `json:"revision"`
}

type SpaceEvent struct {
	Sequence    int64     `json:"sequence"`
	SpaceID     string    `json:"space_id"`
	Kind        string    `json:"kind"`
	PayloadJSON string    `json:"payload_json"`
	CreatedAt   time.Time `json:"created_at"`
}

// ChannelGroup is a member-owned collapsible sidebar group for organizing channels.
type ChannelGroup struct {
	ID              string    `json:"id"`
	SpaceID         string    `json:"space_id"`
	Name            string    `json:"name"`
	Position        int       `json:"position"`
	Collapsed       bool      `json:"collapsed"`
	ConversationIDs []string  `json:"conversation_ids"`
	CreatedAt       time.Time `json:"created_at"`
}

var (
	displayNameRe = regexp.MustCompile(`^[A-Za-z0-9_]{1,32}$`)
	slugRe        = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	channelSlugRe = regexp.MustCompile(`^[a-z0-9]+([_-][a-z0-9]+)*$`)
	avatarSeedRe  = regexp.MustCompile(`^[a-zA-Z0-9:_-]{1,64}$`)
)

func ValidateDisplayName(name string) error {
	if !displayNameRe.MatchString(name) || strings.EqualFold(name, "all") {
		return NewError(CodeInvalidArgument, "display_name must be 1-32 alphanumeric/underscore characters and not 'all'")
	}
	return nil
}

// ValidateAvatarSeed accepts empty (client falls back to member.id) or a short token such as "preset:sprout".
func ValidateAvatarSeed(seed string) error {
	if seed == "" {
		return nil
	}
	if !avatarSeedRe.MatchString(seed) {
		return NewError(CodeInvalidArgument, "avatar_seed must be 1-64 alphanumeric, colon, hyphen, or underscore characters")
	}
	return nil
}

// ReactionEmojis is the fixed allowlist of curated reaction emoji codes.
var ReactionEmojis = []string{"thumbsup", "eyes", "check", "rocket", "fire", "sparkles", "thinking", "party"}

func ValidateReactionEmoji(emoji string) error {
	for _, e := range ReactionEmojis {
		if e == emoji {
			return nil
		}
	}
	return NewError(CodeInvalidArgument, "emoji must be one of "+strings.Join(ReactionEmojis, ", "))
}

// SpaceAccents is the allowlist of Space accent names; the Web UI maps each to its palette.
var SpaceAccents = []string{"flame", "gold", "rose", "iris", "sky"}

// DefaultSpaceAccent is the accent a new Space starts with.
const DefaultSpaceAccent = "flame"

func ValidateSpaceAccent(accent string) error {
	for _, a := range SpaceAccents {
		if a == accent {
			return nil
		}
	}
	return NewError(CodeInvalidArgument, "accent must be one of flame, gold, rose, iris, sky")
}

func ValidateSlug(slug string) error {
	if len(slug) < 1 || len(slug) > 32 || !slugRe.MatchString(slug) {
		return NewError(CodeInvalidArgument, "slug must be 1-32 lowercase alphanumeric characters with single hyphens")
	}
	return nil
}

func ValidateChannelSlug(slug string) error {
	if len(slug) < 1 || len(slug) > 32 || !channelSlugRe.MatchString(slug) {
		return NewError(CodeInvalidArgument, "channel slug must be 1-32 lowercase alphanumeric characters with single hyphens or underscores")
	}
	return nil
}

func ValidateArtifactSlug(slug string) error {
	if len(slug) < 1 || len(slug) > 64 || !channelSlugRe.MatchString(slug) {
		return NewError(CodeInvalidArgument, "artifact slug must be 1-64 lowercase alphanumeric characters with single hyphens or underscores")
	}
	return nil
}

func ValidateTaskStatus(s TaskStatus) error {
	switch s {
	case TaskTodo, TaskInProgress, TaskInReview, TaskDone, TaskClosed:
		return nil
	default:
		return NewError(CodeInvalidArgument, "invalid task status")
	}
}

func ValidateNotifyLevel(n NotifyLevel) error {
	switch n {
	case NotifyAll, NotifyMentions, NotifyMute:
		return nil
	default:
		return NewError(CodeInvalidArgument, "invalid notification level")
	}
}

func ValidatePermission(p Permission) error {
	switch p {
	case PermAgentCreate, PermChannelCreate, PermChannelManageMembers:
		return nil
	default:
		return NewError(CodeInvalidArgument, "invalid permission")
	}
}

const (
	// MaxAttachmentBytes bounds a single uploaded file.
	MaxAttachmentBytes int64 = 100 << 20
	// MaxAttachmentsPerMessage bounds attachments carried by one message.
	MaxAttachmentsPerMessage = 10
)

func ValidateAttachmentName(name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || len(trimmed) > 200 {
		return NewError(CodeInvalidArgument, "attachment name must be 1-200 characters")
	}
	if strings.ContainsAny(trimmed, "/\\\x00") || trimmed == "." || trimmed == ".." {
		return NewError(CodeInvalidArgument, "attachment name must not contain path separators")
	}
	return nil
}
