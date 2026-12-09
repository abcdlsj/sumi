package cli

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/abcdlsj/sumi/internal/datadir"
)

const (
	defaultAdminServerURL = "http://127.0.0.1:8087"
	adminSessionCookie    = "sumi_session"
)

type adminConfig struct {
	ServerURL    string `json:"server_url"`
	SessionToken string `json:"session_token"`
	DefaultSpace string `json:"default_space,omitempty"`
}

type adminClient struct {
	serverURL    string
	sessionToken string
	httpClient   *http.Client
}

func newAdminClient(serverURL, sessionToken string) *adminClient {
	return &adminClient{
		serverURL:    strings.TrimRight(strings.TrimSpace(serverURL), "/"),
		sessionToken: sessionToken,
		httpClient:   &http.Client{Timeout: 30 * time.Second},
	}
}

func (c *adminClient) Do(method, path string, body any) (int, []byte, string, error) {
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, "", err
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, c.serverURL+path, r)
	if err != nil {
		return 0, nil, "", err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.sessionToken != "" {
		req.AddCookie(&http.Cookie{Name: adminSessionCookie, Value: c.sessionToken})
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, nil, "", err
	}
	defer func() { _ = resp.Body.Close() }()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return resp.StatusCode, nil, "", err
	}
	var setCookie string
	for _, ck := range resp.Cookies() {
		if ck.Name == adminSessionCookie && ck.Value != "" {
			setCookie = ck.Value
			break
		}
	}
	return resp.StatusCode, out, setCookie, nil
}

func resolveAdminConfigPath(flagPath string) (string, error) {
	if p := strings.TrimSpace(flagPath); p != "" {
		return p, nil
	}
	if p := strings.TrimSpace(os.Getenv("SUMI_ADMIN_CONFIG")); p != "" {
		return p, nil
	}
	root, err := datadir.Root()
	if err != nil {
		return "", err
	}
	return datadir.AdminConfigPath(root), nil
}

func loadAdminConfig(path string) (adminConfig, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return adminConfig{}, nil
	}
	if err != nil {
		return adminConfig{}, err
	}
	var cfg adminConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return adminConfig{}, err
	}
	return cfg, nil
}

func saveAdminConfig(path string, cfg adminConfig) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func readAdminPassword(flagVal string, fromStdin bool) (string, error) {
	if flagVal != "" {
		return flagVal, nil
	}
	if fromStdin {
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return "", err
		}
		return strings.TrimRight(line, "\r\n"), nil
	}
	if env := os.Getenv("SUMI_PASSWORD"); env != "" {
		return env, nil
	}
	return "", errors.New("password is required (--password, --password-stdin, or SUMI_PASSWORD)")
}

type adminDriverFlags struct {
	driver        string
	provider      string
	command       []string
	piProvider    string
	piModel       string
	piPackages    []string
	agyModel      string
	agyEffort     string
	codexModel    string
	codexEffort   string
	claudeModel   string
	claudeEffort  string
	contextWindow int
	baseURL       string
	model         string
	apiKeyEnv     string
}

func (f *adminDriverFlags) bind(cmd *cobra.Command, defaultDriver string) {
	cmd.Flags().StringVar(&f.driver, "driver", defaultDriver, "acp|builtin")
	cmd.Flags().StringVar(&f.provider, "provider", "", "acp provider: pi|codex|claude|agy")
	cmd.Flags().StringArrayVar(&f.command, "command", nil, "acp launch command (repeatable or space-separated)")
	cmd.Flags().StringVar(&f.piProvider, "pi-provider", "", "acp/pi provider override")
	cmd.Flags().StringVar(&f.piModel, "pi-model", "", "acp/pi model override")
	cmd.Flags().StringSliceVar(&f.piPackages, "pi-package", nil, "acp/pi npm:<pkg> plugin (repeatable or comma-separated)")
	cmd.Flags().StringVar(&f.agyModel, "agy-model", "", "acp/agy model slug (e.g. gemini-4-neon)")
	cmd.Flags().StringVar(&f.agyEffort, "agy-effort", "", "acp/agy thinking effort: low|medium|high|xhigh|max")
	cmd.Flags().StringVar(&f.codexModel, "codex-model", "", "acp/codex model override (e.g. gpt-5.4)")
	cmd.Flags().StringVar(&f.codexEffort, "codex-effort", "", "acp/codex reasoning effort: none|minimal|low|medium|high|xhigh")
	cmd.Flags().StringVar(&f.claudeModel, "claude-model", "", "acp/claude model override (e.g. sonnet, opus, claude-opus-4-6)")
	cmd.Flags().StringVar(&f.claudeEffort, "claude-effort", "", "acp/claude thinking effort: low|medium|high|xhigh|max")
	cmd.Flags().IntVar(&f.contextWindow, "context-window", 0, "acp context window override in tokens")
	cmd.Flags().StringVar(&f.baseURL, "base-url", "", "builtin OpenAI-compatible base URL")
	cmd.Flags().StringVar(&f.model, "model", "", "builtin model")
	cmd.Flags().StringVar(&f.apiKeyEnv, "api-key-env", "", "env var name holding builtin API key (never pass keys on argv)")
}

func (f *adminDriverFlags) toConfig() (string, map[string]any, error) {
	cfg := map[string]any{}
	switch f.driver {
	case "acp":
		if f.provider != "" {
			cfg["provider"] = f.provider
		}
		if cmd := parseCLIArgv(f.command); len(cmd) > 0 {
			cfg["command"] = cmd
		}
		if f.piProvider != "" {
			cfg["pi_provider"] = f.piProvider
		}
		if f.piModel != "" {
			cfg["pi_model"] = f.piModel
		}
		if len(f.piPackages) > 0 {
			cfg["pi_packages"] = f.piPackages
		}
		if f.agyModel != "" {
			cfg["agy_model"] = f.agyModel
		}
		if f.agyEffort != "" {
			cfg["agy_effort"] = f.agyEffort
		}
		if f.codexModel != "" {
			cfg["codex_model"] = f.codexModel
		}
		if f.codexEffort != "" {
			cfg["codex_effort"] = f.codexEffort
		}
		if f.claudeModel != "" {
			cfg["claude_model"] = f.claudeModel
		}
		if f.claudeEffort != "" {
			cfg["claude_effort"] = f.claudeEffort
		}
		if f.contextWindow > 0 {
			cfg["context_window"] = f.contextWindow
		}
	case "builtin":
		cfg["base_url"] = f.baseURL
		cfg["model"] = f.model
		if f.apiKeyEnv != "" {
			key := strings.TrimSpace(os.Getenv(f.apiKeyEnv))
			if key == "" {
				return "", nil, fmt.Errorf("environment variable %s is empty", f.apiKeyEnv)
			}
			cfg["api_key"] = key
		} else if key := strings.TrimSpace(os.Getenv("SUMI_API_KEY")); key != "" {
			cfg["api_key"] = key
		}
	default:
		return "", nil, errors.New("--driver must be acp or builtin")
	}
	return f.driver, cfg, nil
}

func newAdminCommand(stdout io.Writer, fail func(*EnvelopeError, any) error) *cobra.Command {
	var serverFlag, spaceFlag, configFlag string

	adminCmd := &cobra.Command{
		Use:   "admin",
		Short: "Human operator CLI for managing spaces, channels, agents, computers, tasks and permissions",
		PersistentPreRunE: func(_ *cobra.Command, _ []string) error {
			// Enforce strict isolation: agents must never operate the human admin CLI.
			if strings.TrimSpace(os.Getenv("SUMI_DRIVER_TOKEN")) != "" {
				return fail(localError("permission_denied", errors.New("admin CLI cannot run inside an agent sandbox")), nil)
			}
			return nil
		},
	}
	adminCmd.PersistentFlags().StringVar(&serverFlag, "server", "", "Sumi server URL (defaults to saved config, SUMI_SERVER_URL, or http://127.0.0.1:8087)")
	adminCmd.PersistentFlags().StringVarP(&spaceFlag, "space", "s", "", "target space slug (defaults to SUMI_SPACE or saved default space)")
	adminCmd.PersistentFlags().StringVar(&configFlag, "config", "", "admin config path (defaults to ~/.sumi/admin.json)")

	loadCfgAndClient := func(requireAuth bool) (string, adminConfig, *adminClient, error) {
		cfgPath, err := resolveAdminConfigPath(configFlag)
		if err != nil {
			return "", adminConfig{}, nil, fail(localError(codeInternal, err), nil)
		}
		cfg, err := loadAdminConfig(cfgPath)
		if err != nil {
			return "", adminConfig{}, nil, fail(localError(codeInternal, err), nil)
		}
		srv := strings.TrimSpace(serverFlag)
		if srv == "" {
			srv = strings.TrimSpace(cfg.ServerURL)
		}
		if srv == "" {
			srv = strings.TrimSpace(os.Getenv("SUMI_SERVER_URL"))
		}
		if srv == "" {
			srv = defaultAdminServerURL
		}
		if requireAuth && cfg.SessionToken == "" {
			return "", cfg, nil, fail(localError("unauthenticated", errors.New("not signed in; run `sumi admin login` first")), nil)
		}
		return cfgPath, cfg, newAdminClient(srv, cfg.SessionToken), nil
	}

	callJSON := func(c *adminClient, method, path string, body any) (json.RawMessage, error) {
		status, raw, _, err := c.Do(method, path, body)
		if err != nil {
			return nil, fail(localError(codeUnavailable, err), nil)
		}
		if e, data := responseError(status, raw); e != nil {
			return nil, fail(e, data)
		}
		return json.RawMessage(raw), nil
	}

	emitJSON := func(c *adminClient, method, path string, body any) error {
		raw, err := callJSON(c, method, path, body)
		if err != nil {
			return err
		}
		writeEnvelope(stdout, true, raw, nil)
		return nil
	}

	resolveSpace := func(cfg adminConfig, c *adminClient) (string, error) {
		if s := strings.TrimSpace(spaceFlag); s != "" {
			return s, nil
		}
		if s := strings.TrimSpace(os.Getenv("SUMI_SPACE")); s != "" {
			return s, nil
		}
		if s := strings.TrimSpace(cfg.DefaultSpace); s != "" {
			return s, nil
		}
		raw, err := callJSON(c, http.MethodGet, "/api/v1/spaces", nil)
		if err != nil {
			return "", err
		}
		var parsed struct {
			Spaces []struct {
				Slug string `json:"slug"`
			} `json:"spaces"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return "", fail(localError(codeInternal, err), nil)
		}
		if len(parsed.Spaces) == 1 {
			return parsed.Spaces[0].Slug, nil
		}
		return "", fail(localError(codeInvalidArgument, errors.New("space is required (--space, SUMI_SPACE, or `sumi admin use <slug>`)")), nil)
	}

	resolveMember := func(c *adminClient, space, ref string) (string, error) {
		rawRef := strings.TrimSpace(ref)
		if rawRef == "" {
			return "", fail(localError(codeInvalidArgument, errors.New("member id or @name is required")), nil)
		}
		name := strings.TrimPrefix(rawRef, "@")
		raw, err := callJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/members", nil)
		if err != nil {
			return "", err
		}
		var parsed struct {
			Members []struct {
				ID          string `json:"id"`
				DisplayName string `json:"display_name"`
			} `json:"members"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return "", fail(localError(codeInternal, err), nil)
		}
		for _, m := range parsed.Members {
			if m.ID == rawRef || strings.EqualFold(m.DisplayName, name) {
				return m.ID, nil
			}
		}
		return "", fail(targetNotFound(fmt.Sprintf("no member %q in space /%s", rawRef, space)), nil)
	}

	resolveChannel := func(c *adminClient, space, ref string, includeArchived bool) (string, error) {
		rawRef := strings.TrimSpace(ref)
		if rawRef == "" {
			return "", fail(localError(codeInvalidArgument, errors.New("channel id or #slug is required")), nil)
		}
		slug := strings.TrimPrefix(rawRef, "#")
		raw, err := callJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations", nil)
		if err != nil {
			return "", err
		}
		var parsed struct {
			Conversations []conversationRef `json:"conversations"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return "", fail(localError(codeInternal, err), nil)
		}
		for _, conv := range parsed.Conversations {
			if conv.ID == rawRef || ((conv.Kind == "public" || conv.Kind == "private") && strings.EqualFold(conv.Slug, slug)) {
				return conv.ID, nil
			}
		}
		if includeArchived {
			araw, err := callJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/channels/archived", nil)
			if err != nil {
				return "", err
			}
			var aparsed struct {
				Conversations []conversationRef `json:"conversations"`
			}
			if err := json.Unmarshal(araw, &aparsed); err != nil {
				return "", fail(localError(codeInternal, err), nil)
			}
			for _, conv := range aparsed.Conversations {
				if conv.ID == rawRef || strings.EqualFold(conv.Slug, slug) {
					return conv.ID, nil
				}
			}
		}
		return "", fail(targetNotFound(fmt.Sprintf("no channel %q in space /%s", rawRef, space)), nil)
	}

	resolveConversationTarget := func(c *adminClient, space, ref string) (string, error) {
		rawRef := strings.TrimSpace(ref)
		if strings.HasPrefix(rawRef, "dm:") {
			peerName := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(rawRef, "dm:"), "@"))
			memberID, err := resolveMember(c, space, peerName)
			if err != nil {
				return "", err
			}
			dmRaw, err := callJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/dm", map[string]any{"peer_member_id": memberID})
			if err != nil {
				return "", err
			}
			var parsed struct {
				Conversation struct {
					ID string `json:"id"`
				} `json:"conversation"`
			}
			if err := json.Unmarshal(dmRaw, &parsed); err != nil || parsed.Conversation.ID == "" {
				return "", fail(localError(codeInternal, errors.New("invalid dm response")), nil)
			}
			return parsed.Conversation.ID, nil
		}
		if strings.HasPrefix(rawRef, "thread:") {
			id := strings.TrimSpace(strings.TrimPrefix(rawRef, "thread:"))
			if id == "" {
				return "", fail(localError(codeInvalidArgument, errors.New("thread target requires conversation id")), nil)
			}
			return id, nil
		}
		return resolveChannel(c, space, rawRef, false)
	}

	resolveComputer := func(c *adminClient, space, ref string) (string, error) {
		raw, err := callJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/computers", nil)
		if err != nil {
			return "", err
		}
		var parsed struct {
			Computers []struct {
				ID               string `json:"id"`
				Name             string `json:"name"`
				Hostname         string `json:"hostname"`
				ConnectionStatus string `json:"connection_status"`
			} `json:"computers"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return "", fail(localError(codeInternal, err), nil)
		}
		rawRef := strings.TrimSpace(ref)
		if rawRef == "" {
			if len(parsed.Computers) == 1 {
				return parsed.Computers[0].ID, nil
			}
			var online []string
			for _, comp := range parsed.Computers {
				if comp.ConnectionStatus == "online" {
					online = append(online, comp.ID)
				}
			}
			if len(online) == 1 {
				return online[0], nil
			}
			return "", fail(localError(codeInvalidArgument, errors.New("--computer is required when multiple or zero computers are available")), nil)
		}
		for _, comp := range parsed.Computers {
			if comp.ID == rawRef || strings.EqualFold(comp.Name, rawRef) || strings.EqualFold(comp.Hostname, rawRef) {
				return comp.ID, nil
			}
		}
		return "", fail(targetNotFound(fmt.Sprintf("no computer %q in space /%s", rawRef, space)), nil)
	}

	resolveAdminTaskID := func(c *adminClient, space, ref string) (string, error) {
		s := strings.TrimSpace(ref)
		if s == "" {
			return "", fail(localError(codeInvalidArgument, errors.New("task id or #number is required")), nil)
		}
		digits := ""
		switch {
		case strings.HasPrefix(s, "task:#"):
			digits = strings.TrimPrefix(s, "task:#")
		case strings.HasPrefix(s, "#"):
			digits = strings.TrimPrefix(s, "#")
		default:
			if n, err := strconv.ParseInt(s, 10, 64); err == nil && n > 0 {
				digits = s
			}
		}
		if digits == "" {
			return s, nil
		}
		num, err := strconv.ParseInt(digits, 10, 64)
		if err != nil || num <= 0 {
			return "", fail(localError(codeInvalidArgument, errors.New("invalid task number")), nil)
		}
		raw, err := callJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/tasks?status=all", nil)
		if err != nil {
			return "", err
		}
		var parsed struct {
			Tasks []struct {
				ID     string `json:"id"`
				Number int64  `json:"number"`
			} `json:"tasks"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return "", fail(localError(codeInternal, err), nil)
		}
		for _, t := range parsed.Tasks {
			if t.Number == num {
				return t.ID, nil
			}
		}
		return "", fail(targetNotFound(fmt.Sprintf("no task #%d in space /%s", num, space)), nil)
	}

	// --- Auth commands ---
	var loginEmail, loginPass string
	var loginPassStdin bool
	loginCmd := &cobra.Command{
		Use:   "login",
		Short: "Sign in as a human account and save session locally (0600)",
		RunE: func(_ *cobra.Command, _ []string) error {
			pw, err := readAdminPassword(loginPass, loginPassStdin)
			if err != nil {
				return fail(localError(codeInvalidArgument, err), nil)
			}
			cfgPath, cfg, c, err := loadCfgAndClient(false)
			if err != nil {
				return err
			}
			status, raw, tok, err := c.Do(http.MethodPost, "/api/v1/auth/login", map[string]string{
				"email":    loginEmail,
				"password": pw,
			})
			if err != nil {
				return fail(localError(codeUnavailable, err), nil)
			}
			if e, data := responseError(status, raw); e != nil {
				return fail(e, data)
			}
			if tok == "" {
				return fail(localError(codeInternal, errors.New("server returned no session cookie")), nil)
			}
			cfg.ServerURL = c.serverURL
			cfg.SessionToken = tok
			if err := saveAdminConfig(cfgPath, cfg); err != nil {
				return fail(localError(codeInternal, err), nil)
			}
			writeEnvelope(stdout, true, json.RawMessage(raw), nil)
			return nil
		},
	}
	loginCmd.Flags().StringVar(&loginEmail, "email", "", "account email")
	loginCmd.Flags().StringVar(&loginPass, "password", "", "account password (or set SUMI_PASSWORD / --password-stdin)")
	loginCmd.Flags().BoolVar(&loginPassStdin, "password-stdin", false, "read password from stdin")
	_ = loginCmd.MarkFlagRequired("email")
	adminCmd.AddCommand(loginCmd)

	var regEmail, regPass, regName string
	var regPassStdin bool
	registerCmd := &cobra.Command{
		Use:   "register",
		Short: "Register a new human account and save session locally",
		RunE: func(_ *cobra.Command, _ []string) error {
			pw, err := readAdminPassword(regPass, regPassStdin)
			if err != nil {
				return fail(localError(codeInvalidArgument, err), nil)
			}
			cfgPath, cfg, c, err := loadCfgAndClient(false)
			if err != nil {
				return err
			}
			status, raw, tok, err := c.Do(http.MethodPost, "/api/v1/auth/register", map[string]string{
				"email":        regEmail,
				"password":     pw,
				"display_name": regName,
			})
			if err != nil {
				return fail(localError(codeUnavailable, err), nil)
			}
			if e, data := responseError(status, raw); e != nil {
				return fail(e, data)
			}
			if tok == "" {
				return fail(localError(codeInternal, errors.New("server returned no session cookie")), nil)
			}
			cfg.ServerURL = c.serverURL
			cfg.SessionToken = tok
			if err := saveAdminConfig(cfgPath, cfg); err != nil {
				return fail(localError(codeInternal, err), nil)
			}
			writeEnvelope(stdout, true, json.RawMessage(raw), nil)
			return nil
		},
	}
	registerCmd.Flags().StringVar(&regEmail, "email", "", "account email")
	registerCmd.Flags().StringVar(&regName, "name", "", "display name")
	registerCmd.Flags().StringVar(&regPass, "password", "", "account password (or set SUMI_PASSWORD / --password-stdin)")
	registerCmd.Flags().BoolVar(&regPassStdin, "password-stdin", false, "read password from stdin")
	_ = registerCmd.MarkFlagRequired("email")
	_ = registerCmd.MarkFlagRequired("name")
	adminCmd.AddCommand(registerCmd)

	adminCmd.AddCommand(&cobra.Command{
		Use:   "logout",
		Short: "Sign out and clear local admin session",
		RunE: func(_ *cobra.Command, _ []string) error {
			cfgPath, cfg, c, err := loadCfgAndClient(false)
			if err != nil {
				return err
			}
			if cfg.SessionToken != "" {
				_, _, _, _ = c.Do(http.MethodPost, "/api/v1/auth/logout", nil)
			}
			cfg.SessionToken = ""
			if err := saveAdminConfig(cfgPath, cfg); err != nil {
				return fail(localError(codeInternal, err), nil)
			}
			writeEnvelope(stdout, true, map[string]bool{"ok": true}, nil)
			return nil
		},
	})

	adminCmd.AddCommand(&cobra.Command{
		Use:   "whoami",
		Short: "Show current signed-in user, spaces, and default space",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			raw, err := callJSON(c, http.MethodGet, "/api/v1/auth/me", nil)
			if err != nil {
				return err
			}
			var payload map[string]any
			if err := json.Unmarshal(raw, &payload); err != nil {
				return fail(localError(codeInternal, err), nil)
			}
			payload["server_url"] = c.serverURL
			if cfg.DefaultSpace != "" {
				payload["default_space"] = cfg.DefaultSpace
			}
			writeEnvelope(stdout, true, payload, nil)
			return nil
		},
	})

	adminCmd.AddCommand(&cobra.Command{
		Use:   "use <space_slug>",
		Short: "Set the default space for subsequent admin CLI commands",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			cfgPath, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			slug := strings.TrimSpace(a[0])
			if _, err := callJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(slug)+"/bootstrap", nil); err != nil {
				return err
			}
			cfg.DefaultSpace = slug
			if err := saveAdminConfig(cfgPath, cfg); err != nil {
				return fail(localError(codeInternal, err), nil)
			}
			writeEnvelope(stdout, true, map[string]string{"default_space": slug}, nil)
			return nil
		},
	})

	// --- Space commands ---
	spaceCmd := &cobra.Command{Use: "space", Short: "Manage spaces"}
	spaceCmd.AddCommand(&cobra.Command{
		Use:   "list",
		Short: "List spaces you belong to",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, _, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodGet, "/api/v1/spaces", nil)
		},
	})

	var spCreateSlug, spCreateName string
	var spCreateUse bool
	spCreateCmd := &cobra.Command{
		Use:   "create",
		Short: "Create a new space",
		RunE: func(_ *cobra.Command, _ []string) error {
			cfgPath, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			raw, err := callJSON(c, http.MethodPost, "/api/v1/spaces", map[string]string{
				"slug": spCreateSlug,
				"name": spCreateName,
			})
			if err != nil {
				return err
			}
			if spCreateUse {
				cfg.DefaultSpace = spCreateSlug
				_ = saveAdminConfig(cfgPath, cfg)
			}
			writeEnvelope(stdout, true, raw, nil)
			return nil
		},
	}
	spCreateCmd.Flags().StringVar(&spCreateSlug, "slug", "", "space slug")
	spCreateCmd.Flags().StringVar(&spCreateName, "name", "", "space display name")
	spCreateCmd.Flags().BoolVar(&spCreateUse, "use", false, "also set as default space")
	_ = spCreateCmd.MarkFlagRequired("slug")
	_ = spCreateCmd.MarkFlagRequired("name")
	spaceCmd.AddCommand(spCreateCmd)

	var spUpdName, spUpdAccent string
	spUpdateCmd := &cobra.Command{
		Use:   "update [slug]",
		Short: "Update space name or accent color",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			slug := ""
			if len(a) == 1 {
				slug = strings.TrimSpace(a[0])
			} else {
				slug, err = resolveSpace(cfg, c)
				if err != nil {
					return err
				}
			}
			body := map[string]string{}
			if spUpdName != "" {
				body["name"] = spUpdName
			}
			if spUpdAccent != "" {
				body["accent"] = spUpdAccent
			}
			return emitJSON(c, http.MethodPatch, "/api/v1/spaces/"+url.PathEscape(slug), body)
		},
	}
	spUpdateCmd.Flags().StringVar(&spUpdName, "name", "", "new space name")
	spUpdateCmd.Flags().StringVar(&spUpdAccent, "accent", "", "flame|gold|rose|iris|sky")
	spaceCmd.AddCommand(spUpdateCmd)

	var spDeleteYes bool
	spDeleteCmd := &cobra.Command{
		Use:   "delete <slug>",
		Short: "Permanently delete a space and retire its agents (owner only)",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			if !spDeleteYes {
				return fail(localError(codeInvalidArgument, errors.New("pass --yes to confirm permanent space deletion")), nil)
			}
			cfgPath, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			slug := strings.TrimSpace(a[0])
			raw, err := callJSON(c, http.MethodDelete, "/api/v1/spaces/"+url.PathEscape(slug), nil)
			if err != nil {
				return err
			}
			if strings.EqualFold(cfg.DefaultSpace, slug) {
				cfg.DefaultSpace = ""
				_ = saveAdminConfig(cfgPath, cfg)
			}
			writeEnvelope(stdout, true, raw, nil)
			return nil
		},
	}
	spDeleteCmd.Flags().BoolVar(&spDeleteYes, "yes", false, "confirm permanent deletion")
	spaceCmd.AddCommand(spDeleteCmd)
	adminCmd.AddCommand(spaceCmd)

	// --- Computer commands ---
	compCmd := &cobra.Command{Use: "computer", Short: "Manage computers"}
	compCmd.AddCommand(&cobra.Command{
		Use:   "list",
		Short: "List computers visible in the active space",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/computers", nil)
		},
	})
	var compName, compHost, compOS string
	compPairCmd := &cobra.Command{
		Use:   "pair",
		Short: "Register a computer and issue a computer token once",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, _, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			host := strings.TrimSpace(compHost)
			if host == "" {
				host, _ = os.Hostname()
			}
			osName := strings.TrimSpace(compOS)
			if osName == "" {
				if runtime.GOOS == "darwin" {
					osName = "macos"
				} else {
					osName = "linux"
				}
			}
			return emitJSON(c, http.MethodPost, "/api/v1/computers/pair", map[string]string{
				"name":     compName,
				"hostname": host,
				"os":       osName,
			})
		},
	}
	compPairCmd.Flags().StringVar(&compName, "name", "", "computer display name")
	compPairCmd.Flags().StringVar(&compHost, "hostname", "", "hostname (defaults to local hostname)")
	compPairCmd.Flags().StringVar(&compOS, "os", "", "macos|linux (defaults to current OS)")
	_ = compPairCmd.MarkFlagRequired("name")
	compCmd.AddCommand(compPairCmd)
	adminCmd.AddCommand(compCmd)

	// --- Member & Permission commands ---
	memberCmd := &cobra.Command{Use: "member", Aliases: []string{"members"}, Short: "Inspect space members"}
	memberCmd.AddCommand(&cobra.Command{
		Use:   "list",
		Short: "List active humans and agents in the space",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/members", nil)
		},
	})
	adminCmd.AddCommand(memberCmd)

	permCmd := &cobra.Command{Use: "perm", Short: "Grant or revoke member governance permissions"}
	setPerm := func(grant bool) func(*cobra.Command, []string) error {
		return func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			mid, err := resolveMember(c, space, a[0])
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPut,
				"/api/v1/spaces/"+url.PathEscape(space)+"/members/"+url.PathEscape(mid)+"/permissions/"+url.PathEscape(a[1]),
				map[string]bool{"granted": grant},
			)
		}
	}
	permCmd.AddCommand(&cobra.Command{
		Use:   "grant <member_id|@name> <agent.create|channel.create|channel.manage_members>",
		Args:  cobra.ExactArgs(2),
		Short: "Grant a governance permission to a member",
		RunE:  setPerm(true),
	})
	permCmd.AddCommand(&cobra.Command{
		Use:   "revoke <member_id|@name> <agent.create|channel.create|channel.manage_members>",
		Args:  cobra.ExactArgs(2),
		Short: "Revoke a governance permission from a member",
		RunE:  setPerm(false),
	})
	adminCmd.AddCommand(permCmd)

	// --- Channel commands ---
	chCmd := &cobra.Command{Use: "channel", Short: "Manage channels"}
	var chListArchived bool
	chListCmd := &cobra.Command{
		Use:   "list",
		Short: "List channels in the space",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			if chListArchived {
				return emitJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/channels/archived", nil)
			}
			return emitJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations", nil)
		},
	}
	chListCmd.Flags().BoolVar(&chListArchived, "archived", false, "list archived channels instead of active conversations")
	chCmd.AddCommand(chListCmd)

	var chSlug, chKind, chTopic string
	var chMembers []string
	chCreateCmd := &cobra.Command{
		Use:   "create",
		Short: "Create a channel (supports hyphens and underscores in slug)",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			var memberIDs []string
			for _, ref := range chMembers {
				mid, err := resolveMember(c, space, ref)
				if err != nil {
					return err
				}
				memberIDs = append(memberIDs, mid)
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/channels", map[string]any{
				"slug":       chSlug,
				"kind":       chKind,
				"topic":      chTopic,
				"member_ids": memberIDs,
			})
		},
	}
	chCreateCmd.Flags().StringVar(&chSlug, "slug", "", "channel slug (e.g. sumi_dev)")
	chCreateCmd.Flags().StringVar(&chKind, "kind", "public", "public|private")
	chCreateCmd.Flags().StringVar(&chTopic, "topic", "", "channel topic")
	chCreateCmd.Flags().StringSliceVar(&chMembers, "member", nil, "initial member ids or @names (repeatable or comma-separated)")
	_ = chCreateCmd.MarkFlagRequired("slug")
	chCmd.AddCommand(chCreateCmd)

	chCmd.AddCommand(&cobra.Command{
		Use:   "archive <channel_id|#slug>",
		Short: "Archive a channel",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, a[0], false)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/archive", nil)
		},
	})
	chCmd.AddCommand(&cobra.Command{
		Use:   "unarchive <channel_id|#slug>",
		Short: "Restore an archived channel",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, a[0], true)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/unarchive", nil)
		},
	})

	var chDelYes bool
	chDelCmd := &cobra.Command{
		Use:   "delete <channel_id|#slug>",
		Short: "Permanently delete a non-#general channel and its history",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			if !chDelYes {
				return fail(localError(codeInvalidArgument, errors.New("pass --yes to confirm permanent channel deletion")), nil)
			}
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, a[0], true)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodDelete, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid), nil)
		},
	}
	chDelCmd.Flags().BoolVar(&chDelYes, "yes", false, "confirm permanent deletion")
	chCmd.AddCommand(chDelCmd)

	chCmd.AddCommand(&cobra.Command{
		Use:   "members <channel_id|#slug>",
		Short: "List members of a channel",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, a[0], true)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/members", nil)
		},
	})
	chCmd.AddCommand(&cobra.Command{
		Use:   "invite <channel_id|#slug> <member_id|@name>",
		Short: "Invite a member to a channel",
		Args:  cobra.ExactArgs(2),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, a[0], false)
			if err != nil {
				return err
			}
			mid, err := resolveMember(c, space, a[1])
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/members", map[string]string{
				"member_id": mid,
			})
		},
	})
	chCmd.AddCommand(&cobra.Command{
		Use:   "remove <channel_id|#slug> <member_id|@name>",
		Short: "Remove a member from a channel",
		Args:  cobra.ExactArgs(2),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, a[0], false)
			if err != nil {
				return err
			}
			mid, err := resolveMember(c, space, a[1])
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodDelete, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/members/"+url.PathEscape(mid), nil)
		},
	})
	chCmd.AddCommand(&cobra.Command{
		Use:   "notify <channel_id|#slug> <all|mentions|mute>",
		Short: "Set your notification level in a channel",
		Args:  cobra.ExactArgs(2),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, a[0], false)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPut, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/notify", map[string]string{
				"level": a[1],
			})
		},
	})
	adminCmd.AddCommand(chCmd)

	// --- Agent commands ---
	agCmd := &cobra.Command{Use: "agent", Short: "Manage agents"}
	agCmd.AddCommand(&cobra.Command{
		Use:   "list",
		Short: "List active agents in the space",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			raw, err := callJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/members", nil)
			if err != nil {
				return err
			}
			var parsed struct {
				Members []map[string]any `json:"members"`
			}
			if err := json.Unmarshal(raw, &parsed); err != nil {
				return fail(localError(codeInternal, err), nil)
			}
			agents := make([]map[string]any, 0)
			for _, m := range parsed.Members {
				if m["kind"] == "agent" {
					agents = append(agents, m)
				}
			}
			writeEnvelope(stdout, true, map[string]any{"agents": agents}, nil)
			return nil
		},
	})

	var agName, agRole, agComputer string
	var agCreateDriver adminDriverFlags
	agCreateCmd := &cobra.Command{
		Use:   "create",
		Short: "Create a new agent directly (no action card needed for humans)",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			compID, err := resolveComputer(c, space, agComputer)
			if err != nil {
				return err
			}
			dk, dcfg, err := agCreateDriver.toConfig()
			if err != nil {
				return fail(localError(codeInvalidArgument, err), nil)
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/agents", map[string]any{
				"display_name":  agName,
				"role_text":     agRole,
				"computer_id":   compID,
				"driver_kind":   dk,
				"driver_config": dcfg,
			})
		},
	}
	agCreateCmd.Flags().StringVar(&agName, "name", "", "display_name (auto-assigned from name pool when omitted)")
	agCreateCmd.Flags().StringVar(&agRole, "role", "", "role instructions")
	agCreateCmd.Flags().StringVar(&agComputer, "computer", "", "computer id or name (auto-selected when unambiguous)")
	agCreateDriver.bind(agCreateCmd, "acp")
	agCmd.AddCommand(agCreateCmd)

	var agUpdName, agUpdRole string
	agUpdateCmd := &cobra.Command{
		Use:   "update <agent_id|@name>",
		Short: "Update an agent's display name and/or role instructions",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			aid, err := resolveMember(c, space, a[0])
			if err != nil {
				return err
			}
			body := map[string]any{}
			if cmd.Flags().Changed("name") {
				body["display_name"] = agUpdName
			}
			if cmd.Flags().Changed("role") {
				body["role_text"] = agUpdRole
			}
			if len(body) == 0 {
				return fail(localError(codeInvalidArgument, errors.New("pass --name and/or --role")), nil)
			}
			return emitJSON(c, http.MethodPatch, "/api/v1/spaces/"+url.PathEscape(space)+"/agents/"+url.PathEscape(aid), body)
		},
	}
	agUpdateCmd.Flags().StringVar(&agUpdName, "name", "", "new display name")
	agUpdateCmd.Flags().StringVar(&agUpdRole, "role", "", "new role instructions")
	agCmd.AddCommand(agUpdateCmd)

	var agDrvFlags adminDriverFlags
	agDriverCmd := &cobra.Command{
		Use:   "driver <agent_id|@name>",
		Short: "Update an agent's driver and model configuration",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			aid, err := resolveMember(c, space, a[0])
			if err != nil {
				return err
			}
			dk, dcfg, err := agDrvFlags.toConfig()
			if err != nil {
				return fail(localError(codeInvalidArgument, err), nil)
			}
			return emitJSON(c, http.MethodPut, "/api/v1/spaces/"+url.PathEscape(space)+"/agents/"+url.PathEscape(aid)+"/driver", map[string]any{
				"driver_kind":   dk,
				"driver_config": dcfg,
			})
		},
	}
	agDrvFlags.bind(agDriverCmd, "acp")
	agCmd.AddCommand(agDriverCmd)

	agCmd.AddCommand(&cobra.Command{
		Use:   "control <agent_id|@name> <restart|reset_session|reset_memory|stop_turn>",
		Short: "Control a running agent's runtime session or memory",
		Args:  cobra.ExactArgs(2),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			aid, err := resolveMember(c, space, a[0])
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/agents/"+url.PathEscape(aid)+"/control", map[string]string{
				"action": a[1],
			})
		},
	})

	var agRetireYes bool
	agRetireCmd := &cobra.Command{
		Use:   "retire <agent_id|@name>",
		Short: "Retire an agent, stop its sidecar, and free its display name",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			if !agRetireYes {
				return fail(localError(codeInvalidArgument, errors.New("pass --yes to confirm retiring the agent")), nil)
			}
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			aid, err := resolveMember(c, space, a[0])
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodDelete, "/api/v1/spaces/"+url.PathEscape(space)+"/agents/"+url.PathEscape(aid), nil)
		},
	}
	agRetireCmd.Flags().BoolVar(&agRetireYes, "yes", false, "confirm retirement")
	agCmd.AddCommand(agRetireCmd)
	adminCmd.AddCommand(agCmd)

	// --- Human Send / Read / Tasks ---
	var sendBody, sendReplyTo string
	sendCmd := &cobra.Command{
		Use:   "send <channel_id|#slug|dm:@name|thread:id>",
		Short: "Send a message as the signed-in human operator",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveConversationTarget(c, space, a[0])
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/messages", map[string]any{
				"body_markdown":       sendBody,
				"reply_to_message_id": sendReplyTo,
			})
		},
	}
	sendCmd.Flags().StringVar(&sendBody, "body", "", "markdown body")
	sendCmd.Flags().StringVar(&sendReplyTo, "reply-to", "", "optional message id to open a side thread")
	_ = sendCmd.MarkFlagRequired("body")
	adminCmd.AddCommand(sendCmd)

	var readLimit int
	readCmd := &cobra.Command{
		Use:   "read <channel_id|#slug|dm:@name|thread:id>",
		Short: "Read recent messages from a conversation",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveConversationTarget(c, space, a[0])
			if err != nil {
				return err
			}
			q := fmt.Sprintf("?latest=true&limit=%d&mark_read=false", readLimit)
			return emitJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/conversations/"+url.PathEscape(cid)+"/messages"+q, nil)
		},
	}
	readCmd.Flags().IntVar(&readLimit, "limit", 50, "max messages to return")
	adminCmd.AddCommand(readCmd)

	taskCmd := &cobra.Command{Use: "task", Short: "Manage tasks in the active space"}
	var taskStatusFilter string
	tListCmd := &cobra.Command{
		Use:   "list",
		Short: "List tasks",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodGet, "/api/v1/spaces/"+url.PathEscape(space)+"/tasks?status="+url.QueryEscape(taskStatusFilter), nil)
		},
	}
	tListCmd.Flags().StringVar(&taskStatusFilter, "status", "active", "active|todo|in_progress|in_review|done|closed|all")
	taskCmd.AddCommand(tListCmd)

	var tCh, tTitle, tDesc, tAssignee string
	tCreateCmd := &cobra.Command{
		Use:   "create",
		Short: "Create a task in a channel",
		RunE: func(_ *cobra.Command, _ []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			cid, err := resolveChannel(c, space, tCh, false)
			if err != nil {
				return err
			}
			body := map[string]any{
				"channel_id":  cid,
				"title":       tTitle,
				"description": tDesc,
			}
			if tAssignee != "" {
				mid, err := resolveMember(c, space, tAssignee)
				if err != nil {
					return err
				}
				body["assignee_member_id"] = mid
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/tasks", body)
		},
	}
	tCreateCmd.Flags().StringVar(&tCh, "channel", "", "channel id or #slug")
	tCreateCmd.Flags().StringVar(&tTitle, "title", "", "task title")
	tCreateCmd.Flags().StringVar(&tDesc, "description", "", "task description")
	tCreateCmd.Flags().StringVar(&tAssignee, "assignee", "", "assignee id or @name")
	_ = tCreateCmd.MarkFlagRequired("channel")
	_ = tCreateCmd.MarkFlagRequired("title")
	taskCmd.AddCommand(tCreateCmd)

	taskCmd.AddCommand(&cobra.Command{
		Use:   "status <task_id|#N> <todo|in_progress|in_review|done|closed>",
		Short: "Update task status",
		Args:  cobra.ExactArgs(2),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			tid, err := resolveAdminTaskID(c, space, a[0])
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPut, "/api/v1/spaces/"+url.PathEscape(space)+"/tasks/"+url.PathEscape(tid)+"/status", map[string]string{
				"status": a[1],
			})
		},
	})

	var tAssignTo, tAssignReason string
	tAssignCmd := &cobra.Command{
		Use:   "assign <task_id|#N>",
		Short: "Assign a task to a member",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			_, cfg, c, err := loadCfgAndClient(true)
			if err != nil {
				return err
			}
			space, err := resolveSpace(cfg, c)
			if err != nil {
				return err
			}
			tid, err := resolveAdminTaskID(c, space, a[0])
			if err != nil {
				return err
			}
			mid, err := resolveMember(c, space, tAssignTo)
			if err != nil {
				return err
			}
			return emitJSON(c, http.MethodPost, "/api/v1/spaces/"+url.PathEscape(space)+"/tasks/"+url.PathEscape(tid)+"/assign", map[string]string{
				"assignee_member_id": mid,
				"reason":             tAssignReason,
			})
		},
	}
	tAssignCmd.Flags().StringVar(&tAssignTo, "to", "", "assignee id or @name")
	tAssignCmd.Flags().StringVar(&tAssignReason, "reason", "", "one-line handoff reason")
	_ = tAssignCmd.MarkFlagRequired("to")
	taskCmd.AddCommand(tAssignCmd)
	adminCmd.AddCommand(taskCmd)

	return adminCmd
}
