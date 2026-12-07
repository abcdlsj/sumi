package domain

// HostSkillItem describes a single skill discovered on a Computer host.
type HostSkillItem struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Path        string `json:"path"`
	Source      string `json:"source"`
	SourceDir   string `json:"source_dir,omitempty"`
	Group       string `json:"group,omitempty"`
}

// HostMCPItem describes a redacted MCP server discovered in a Computer host's client configs.
// Secret env and header values never leave the Computer; only key names are exposed.
type HostMCPItem struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Source     string   `json:"source"`
	Transport  string   `json:"transport"`
	Command    string   `json:"command,omitempty"`
	Args       []string `json:"args,omitempty"`
	Cwd        string   `json:"cwd,omitempty"`
	URL        string   `json:"url,omitempty"`
	EnvKeys    []string `json:"env_keys,omitempty"`
	HeaderKeys []string `json:"header_keys,omitempty"`
}

// HostExtensionsCatalog is the read-only inventory of Skills and MCP servers discovered on a Computer.
type HostExtensionsCatalog struct {
	Skills     []HostSkillItem `json:"skills"`
	MCPServers []HostMCPItem   `json:"mcp_servers"`
}
