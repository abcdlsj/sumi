package ryndriver

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/abcdlsj/ryn"
	"github.com/abcdlsj/sumi/internal/domain"
)

type hostSkillRoot struct {
	source string
	dir    string
	group  string
}

type hostMCPConfigFile struct {
	source string
	path   string
	format string // "json" | "codex_toml"
}

type hostMCPDefinition struct {
	source    string
	name      string
	transport string
	command   string
	args      []string
	env       map[string]string
	cwd       string
	url       string
	headers   map[string]string
}

// DiscoverHostExtensions scans common host skill directories and MCP client configs
// in read-only mode. Secret env/header values are never returned; only key names are included.
func DiscoverHostExtensions() *domain.HostExtensionsCatalog {
	home, _ := os.UserHomeDir()
	return discoverHostExtensionsFromHome(home)
}

func discoverHostExtensionsFromHome(home string) *domain.HostExtensionsCatalog {
	skills := discoverHostSkills(home)
	defs := loadHostMCPDefinitions(home)
	mcps := make([]domain.HostMCPItem, 0, len(defs))
	for _, d := range defs {
		mcps = append(mcps, domain.HostMCPItem{
			ID:         d.source + ":" + d.name,
			Name:       d.name,
			Source:     d.source,
			Transport:  d.transport,
			Command:    d.command,
			Args:       append([]string(nil), d.args...),
			Cwd:        d.cwd,
			URL:        d.url,
			EnvKeys:    sortedMapKeys(d.env),
			HeaderKeys: sortedMapKeys(d.headers),
		})
	}
	return &domain.HostExtensionsCatalog{
		Skills:     skills,
		MCPServers: mcps,
	}
}

func defaultHostSkillRoots(home string) []hostSkillRoot {
	if home == "" {
		return nil
	}
	codexRoot := resolveHostDir("CODEX_HOME", filepath.Join(home, ".codex"))
	piRoot := resolveHostDir("PI_CODING_AGENT_DIR", filepath.Join(home, ".pi", "agent"))
	geminiRoot := resolveHostDir("GEMINI_DIR", filepath.Join(home, ".gemini"))
	roots := []hostSkillRoot{
		{source: "agents", dir: filepath.Join(home, ".agents", "skills")},
		{source: "claude", dir: filepath.Join(home, ".claude", "skills")},
	}
	roots = append(roots, claudePluginSkillRoots(home)...)
	roots = append(roots,
		hostSkillRoot{source: "codex", dir: filepath.Join(codexRoot, "skills")},
		hostSkillRoot{source: "pi", dir: filepath.Join(piRoot, "skills")},
		// The agy CLI reads ~/.gemini/config and ~/.gemini/antigravity-cli; ~/.gemini/antigravity
		// is the older layout and is kept for hosts that still have it.
		hostSkillRoot{source: "agy", dir: filepath.Join(geminiRoot, "config", "skills")},
		hostSkillRoot{source: "agy", dir: filepath.Join(geminiRoot, "antigravity-cli", "skills")},
		hostSkillRoot{source: "agy", dir: filepath.Join(geminiRoot, "antigravity", "skills")},
		hostSkillRoot{source: "gemini", dir: filepath.Join(geminiRoot, "skills")},
	)
	return roots
}

func claudePluginSkillRoots(home string) []hostSkillRoot {
	raw, err := os.ReadFile(filepath.Join(home, ".claude", "plugins", "installed_plugins.json"))
	if err != nil {
		return nil
	}
	var doc struct {
		Plugins map[string][]struct {
			InstallPath string `json:"installPath"`
		} `json:"plugins"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Plugins) == 0 {
		return nil
	}
	keys := make([]string, 0, len(doc.Plugins))
	for k := range doc.Plugins {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var roots []hostSkillRoot
	for _, pluginKey := range keys {
		group := strings.TrimSpace(pluginKey)
		for _, inst := range doc.Plugins[pluginKey] {
			installPath := strings.TrimSpace(inst.InstallPath)
			if installPath == "" {
				continue
			}
			skillsDir := filepath.Join(installPath, "skills")
			fi, err := os.Stat(skillsDir)
			if err != nil || !fi.IsDir() {
				continue
			}
			roots = append(roots, hostSkillRoot{
				source: "claude",
				dir:    skillsDir,
				group:  group,
			})
			break
		}
	}
	return roots
}

func deriveSkillGroupFromPath(skillPath string) string {
	clean := filepath.Clean(skillPath)
	base := filepath.Base(clean)
	if strings.EqualFold(base, "SKILL.md") {
		base = filepath.Base(filepath.Dir(clean))
	}
	colon := strings.IndexByte(base, ':')
	if colon <= 0 {
		return ""
	}
	prefix := strings.TrimSpace(base[:colon])
	if !strings.Contains(prefix, "@") {
		return ""
	}
	return prefix
}

func skillDriverKey(source string) string {
	if source == "gemini" {
		return "agy"
	}
	return source
}

func shortenHomeDir(dir, home string) string {
	cleanDir := filepath.Clean(dir)
	if home == "" {
		return filepath.ToSlash(cleanDir)
	}
	cleanHome := filepath.Clean(home)
	if cleanDir == cleanHome {
		return "~"
	}
	rel, err := filepath.Rel(cleanHome, cleanDir)
	if err == nil && rel != "" && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
		return "~/" + filepath.ToSlash(rel)
	}
	return filepath.ToSlash(cleanDir)
}

func discoverHostSkills(home string) []domain.HostSkillItem {
	roots := defaultHostSkillRoots(home)
	seenRealByDriver := make(map[string]map[string]struct{})
	seenNameByDriver := make(map[string]map[string]struct{})
	var out []domain.HostSkillItem

	for _, root := range roots {
		found, err := ryn.DiscoverSkills([]string{root.dir}, root.source)
		if err != nil || len(found) == 0 {
			continue
		}
		sort.Slice(found, func(i, j int) bool {
			ni, nj := strings.ToLower(found[i].Name), strings.ToLower(found[j].Name)
			if ni != nj {
				return ni < nj
			}
			return found[i].Path < found[j].Path
		})
		driverKey := skillDriverKey(root.source)
		seenReal := seenRealByDriver[driverKey]
		if seenReal == nil {
			seenReal = make(map[string]struct{})
			seenRealByDriver[driverKey] = seenReal
		}
		seenName := seenNameByDriver[driverKey]
		if seenName == nil {
			seenName = make(map[string]struct{})
			seenNameByDriver[driverKey] = seenName
		}
		sourceDir := shortenHomeDir(root.dir, home)
		for _, sk := range found {
			canon := sk.Path
			if resolved, err := filepath.EvalSymlinks(sk.Path); err == nil {
				canon = resolved
			} else if abs, err := filepath.Abs(sk.Path); err == nil {
				canon = abs
			}
			if _, dup := seenReal[canon]; dup {
				continue
			}
			normName := strings.ToLower(strings.TrimSpace(sk.Name))
			if normName != "" {
				if _, dup := seenName[normName]; dup {
					continue
				}
				seenName[normName] = struct{}{}
			}
			seenReal[canon] = struct{}{}
			group := root.group
			if group == "" {
				group = deriveSkillGroupFromPath(sk.Path)
			}
			out = append(out, domain.HostSkillItem{
				Name:        sk.Name,
				Description: sk.Description,
				Path:        sk.Path,
				Source:      root.source,
				SourceDir:   sourceDir,
				Group:       group,
			})
		}
	}

	return out
}

func defaultHostMCPFiles(home string) []hostMCPConfigFile {
	if home == "" {
		return nil
	}
	codexRoot := resolveHostDir("CODEX_HOME", filepath.Join(home, ".codex"))
	piRoot := resolveHostDir("PI_CODING_AGENT_DIR", filepath.Join(home, ".pi", "agent"))
	geminiRoot := resolveHostDir("GEMINI_DIR", filepath.Join(home, ".gemini"))
	return []hostMCPConfigFile{
		{source: "claude", path: filepath.Join(home, ".claude.json"), format: "json"},
		{source: "claude", path: filepath.Join(home, ".claude", "settings.json"), format: "json"},
		{source: "codex", path: filepath.Join(codexRoot, "config.toml"), format: "codex_toml"},
		{source: "agy", path: filepath.Join(geminiRoot, "config", "mcp_config.json"), format: "json"},
		{source: "agy", path: filepath.Join(geminiRoot, "antigravity", "mcp_config.json"), format: "json"},
		{source: "pi", path: filepath.Join(piRoot, "mcp.json"), format: "json"},
		{source: "agents", path: filepath.Join(home, ".agents", "mcp_config.json"), format: "json"},
	}
}

func loadHostMCPDefinitions(home string) []hostMCPDefinition {
	files := defaultHostMCPFiles(home)
	seen := make(map[string]struct{})
	var out []hostMCPDefinition

	for _, f := range files {
		var parsed []hostMCPDefinition
		switch f.format {
		case "json":
			parsed = parseStandardMCPJSONFile(f.path, f.source)
		case "codex_toml":
			parsed = parseCodexMCPTOMLFile(f.path, f.source)
		}
		for _, def := range parsed {
			key := def.source + ":" + def.name
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, def)
		}
	}

	sort.Slice(out, func(i, j int) bool {
		if strings.ToLower(out[i].name) != strings.ToLower(out[j].name) {
			return strings.ToLower(out[i].name) < strings.ToLower(out[j].name)
		}
		return out[i].source < out[j].source
	})
	return out
}

func resolveHostMCPDefinition(defs []hostMCPDefinition, source, name string) (hostMCPDefinition, bool) {
	source = strings.ToLower(strings.TrimSpace(source))
	name = strings.TrimSpace(name)
	for _, d := range defs {
		if d.source == source && d.name == name {
			return d, true
		}
	}
	return hostMCPDefinition{}, false
}

func parseStandardMCPJSONFile(path, source string) []hostMCPDefinition {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var doc struct {
		MCPServers map[string]struct {
			Type      string            `json:"type"`
			Transport string            `json:"transport"`
			Command   string            `json:"command"`
			Args      []string          `json:"args"`
			Env       map[string]string `json:"env"`
			Cwd       string            `json:"cwd"`
			URL       string            `json:"url"`
			ServerURL string            `json:"serverUrl"`
			Headers   map[string]string `json:"headers"`
			Disabled  bool              `json:"disabled"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.MCPServers) == 0 {
		return nil
	}
	var out []hostMCPDefinition
	for name, entry := range doc.MCPServers {
		name = strings.TrimSpace(name)
		if name == "" || entry.Disabled {
			continue
		}
		urlVal := strings.TrimSpace(entry.URL)
		if urlVal == "" {
			urlVal = strings.TrimSpace(entry.ServerURL)
		}
		cmd := strings.TrimSpace(entry.Command)
		transport := strings.ToLower(strings.TrimSpace(entry.Transport))
		if transport == "" {
			transport = strings.ToLower(strings.TrimSpace(entry.Type))
		}
		if transport == "" || transport == "sse" || transport == "streamable-http" || transport == "streamable_http" {
			if urlVal != "" && cmd == "" {
				transport = "http"
			} else {
				transport = "stdio"
			}
		}
		if transport != "http" && transport != "stdio" {
			if urlVal != "" && cmd == "" {
				transport = "http"
			} else {
				transport = "stdio"
			}
		}
		if transport == "stdio" && cmd == "" {
			continue
		}
		if transport == "http" && urlVal == "" {
			continue
		}
		out = append(out, hostMCPDefinition{
			source:    source,
			name:      name,
			transport: transport,
			command:   cmd,
			args:      append([]string(nil), entry.Args...),
			env:       cloneStringMap(entry.Env),
			cwd:       strings.TrimSpace(entry.Cwd),
			url:       urlVal,
			headers:   cloneStringMap(entry.Headers),
		})
	}
	return out
}

// parseCodexMCPTOMLFile parses [mcp_servers.<name>] tables (and nested .env / .http_headers tables)
// from Codex's config.toml without external dependencies.
func parseCodexMCPTOMLFile(path, source string) []hostMCPDefinition {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()

	byName := make(map[string]*hostMCPDefinition)
	var order []string
	ensure := func(name string) *hostMCPDefinition {
		if d, ok := byName[name]; ok {
			return d
		}
		d := &hostMCPDefinition{
			source:  source,
			name:    name,
			env:     map[string]string{},
			headers: map[string]string{},
		}
		byName[name] = d
		order = append(order, name)
		return d
	}

	var curName, curSub string // curSub: "" | "env" | "http_headers"
	disabled := make(map[string]bool)

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(stripTOMLComment(scanner.Text()))
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			header := strings.TrimSpace(line[1 : len(line)-1])
			curName, curSub = "", ""
			if strings.HasPrefix(header, "mcp_servers.") {
				rest := strings.TrimPrefix(header, "mcp_servers.")
				parts := splitTOMLHeaderPath(rest)
				if len(parts) == 1 && parts[0] != "" {
					curName = parts[0]
					ensure(curName)
				} else if len(parts) == 2 && parts[0] != "" && (parts[1] == "env" || parts[1] == "http_headers") {
					curName = parts[0]
					curSub = parts[1]
					ensure(curName)
				}
			}
			continue
		}
		if curName == "" {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := unquoteTOMLKey(strings.TrimSpace(line[:eq]))
		val := strings.TrimSpace(line[eq+1:])
		if key == "" {
			continue
		}
		d := ensure(curName)
		switch curSub {
		case "env":
			if s, ok := parseTOMLString(val); ok {
				d.env[key] = s
			}
		case "http_headers":
			if s, ok := parseTOMLString(val); ok {
				d.headers[key] = s
			}
		default:
			switch key {
			case "command":
				if s, ok := parseTOMLString(val); ok {
					d.command = s
				}
			case "args":
				d.args = parseTOMLStringArray(val)
			case "cwd":
				if s, ok := parseTOMLString(val); ok {
					d.cwd = s
				}
			case "url":
				if s, ok := parseTOMLString(val); ok {
					d.url = s
				}
			case "enabled":
				if strings.EqualFold(val, "false") {
					disabled[curName] = true
				}
			case "env":
				for k, v := range parseTOMLInlineTable(val) {
					d.env[k] = v
				}
			case "http_headers":
				for k, v := range parseTOMLInlineTable(val) {
					d.headers[k] = v
				}
			}
		}
	}

	var out []hostMCPDefinition
	for _, name := range order {
		if disabled[name] {
			continue
		}
		d := byName[name]
		if d.url != "" && d.command == "" {
			d.transport = "http"
		} else if d.command != "" {
			d.transport = "stdio"
		} else {
			continue
		}
		if len(d.env) == 0 {
			d.env = nil
		}
		if len(d.headers) == 0 {
			d.headers = nil
		}
		out = append(out, *d)
	}
	return out
}

func stripTOMLComment(line string) string {
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble && c == '\\' {
			escaped = true
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
		} else if c == '\'' && !inDouble {
			inSingle = !inSingle
		} else if c == '#' && !inSingle && !inDouble {
			return line[:i]
		}
	}
	return line
}

func splitTOMLHeaderPath(s string) []string {
	var parts []string
	var cur strings.Builder
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if inQuote != 0 {
			if c == inQuote {
				inQuote = 0
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		if c == '"' || c == '\'' {
			inQuote = c
		} else if c == '.' {
			parts = append(parts, strings.TrimSpace(cur.String()))
			cur.Reset()
		} else {
			cur.WriteByte(c)
		}
	}
	parts = append(parts, strings.TrimSpace(cur.String()))
	return parts
}

func unquoteTOMLKey(s string) string {
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

func parseTOMLString(s string) (string, bool) {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var out string
		if err := json.Unmarshal([]byte(s), &out); err == nil {
			return out, true
		}
		return s[1 : len(s)-1], true
	}
	if len(s) >= 2 && s[0] == '\'' && s[len(s)-1] == '\'' {
		return s[1 : len(s)-1], true
	}
	return "", false
}

func parseTOMLStringArray(s string) []string {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, "[") || !strings.HasSuffix(s, "]") {
		return nil
	}
	var arr []string
	if err := json.Unmarshal([]byte(s), &arr); err == nil {
		return arr
	}
	inner := strings.TrimSpace(s[1 : len(s)-1])
	if inner == "" {
		return nil
	}
	for _, part := range splitTOMLComma(inner) {
		if str, ok := parseTOMLString(part); ok {
			arr = append(arr, str)
		}
	}
	return arr
}

func parseTOMLInlineTable(s string) map[string]string {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, "{") || !strings.HasSuffix(s, "}") {
		return nil
	}
	inner := strings.TrimSpace(s[1 : len(s)-1])
	if inner == "" {
		return nil
	}
	out := make(map[string]string)
	for _, entry := range splitTOMLComma(inner) {
		eq := strings.IndexByte(entry, '=')
		if eq <= 0 {
			continue
		}
		k := unquoteTOMLKey(strings.TrimSpace(entry[:eq]))
		v, ok := parseTOMLString(strings.TrimSpace(entry[eq+1:]))
		if k != "" && ok {
			out[k] = v
		}
	}
	return out
}

func splitTOMLComma(s string) []string {
	var parts []string
	var cur strings.Builder
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			continue
		}
		if inDouble && c == '\\' {
			cur.WriteByte(c)
			escaped = true
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
		} else if c == '\'' && !inDouble {
			inSingle = !inSingle
		} else if c == ',' && !inSingle && !inDouble {
			parts = append(parts, strings.TrimSpace(cur.String()))
			cur.Reset()
			continue
		}
		cur.WriteByte(c)
	}
	if rest := strings.TrimSpace(cur.String()); rest != "" {
		parts = append(parts, rest)
	}
	return parts
}

func sortedMapKeys(m map[string]string) []string {
	if len(m) == 0 {
		return nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func cloneStringMap(m map[string]string) map[string]string {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}
