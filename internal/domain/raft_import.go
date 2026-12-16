package domain

import "time"

// RaftDiscoveredAgent describes one local Raft agent directory found under <raftHome>/agents/<dir>.
type RaftDiscoveredAgent struct {
	SourceDir          string    `json:"source_dir"`
	InferredName       string    `json:"inferred_name,omitempty"`
	InferredRole       string    `json:"inferred_role,omitempty"`
	HasMemoryMD        bool      `json:"has_memory_md"`
	MemoryBytes        int64     `json:"memory_bytes"`
	NotesCount         int       `json:"notes_count"`
	WorkspaceFileCount int       `json:"workspace_file_count"`
	LastModified       time.Time `json:"last_modified,omitempty"`
}

// RaftDiscoverResult is returned by a Computer when probing local Raft data directories.
type RaftDiscoverResult struct {
	RaftHome     string                `json:"raft_home"`
	HomesChecked []string              `json:"homes_checked,omitempty"`
	Agents       []RaftDiscoveredAgent `json:"agents"`
}

// RaftMigrateAgentResult reports what files were copied into a newly created Sumi agent home.
type RaftMigrateAgentResult struct {
	MemoryCopied         bool `json:"memory_copied"`
	NotesCopied          int  `json:"notes_copied"`
	WorkspaceFilesCopied int  `json:"workspace_files_copied"`
}
