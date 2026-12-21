package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/spf13/cobra"

	"github.com/abcdlsj/sumi/internal/datadir"
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/pair"
)

type Client struct {
	socketPath  string
	driverToken string
	httpClient  *http.Client
	retryDelays []time.Duration

	convsMu       sync.Mutex
	convsCached   bool
	convsCache    []conversationRef
	tasksMu       sync.Mutex
	tasksCached   bool
	tasksCache    []taskRef
	membersMu     sync.Mutex
	membersCached bool
	membersCache  []memberRef
}

const cliBatchConcurrency = 4

var defaultCLIRetryDelays = []time.Duration{
	50 * time.Millisecond,
	100 * time.Millisecond,
	200 * time.Millisecond,
	400 * time.Millisecond,
	800 * time.Millisecond,
	1500 * time.Millisecond,
	2000 * time.Millisecond,
}

func NewFromEnv() (*Client, error) {
	sock := os.Getenv("SUMI_SOCKET")
	tok := os.Getenv("SUMI_DRIVER_TOKEN")
	if sock == "" || tok == "" {
		return nil, errors.New("SUMI_SOCKET and SUMI_DRIVER_TOKEN must be set")
	}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}
	return &Client{
		socketPath:  sock,
		driverToken: tok,
		httpClient:  &http.Client{Transport: tr, Timeout: 30 * time.Second},
	}, nil
}

func (c *Client) Do(method, path string, body any) (int, []byte, error) {
	return c.DoWithKey(method, path, body, "")
}

// DoWithKey sends a JSON request with an optional Idempotency-Key header.
func (c *Client) DoWithKey(method, path string, body any, idemKey string) (int, []byte, error) {
	var r io.Reader
	contentType := ""
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		r = bytes.NewReader(raw)
		contentType = "application/json"
	}
	return c.doKeyed(method, path, r, contentType, idemKey)
}

func (c *Client) do(method, path string, r io.Reader, contentType string) (int, []byte, error) {
	return c.doKeyed(method, path, r, contentType, "")
}

func isRetryableCLIRequest(method, idemKey string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPut, http.MethodDelete:
		return true
	default:
		return strings.TrimSpace(idemKey) != ""
	}
}

func (c *Client) doKeyed(method, path string, r io.Reader, contentType, idemKey string) (int, []byte, error) {
	var bodyBytes []byte
	canReplay := r == nil
	if r != nil && isRetryableCLIRequest(method, idemKey) {
		var err error
		bodyBytes, err = io.ReadAll(r)
		if err != nil {
			return 0, nil, err
		}
		canReplay = true
	}
	delays := c.retryDelays
	if delays == nil {
		delays = defaultCLIRetryDelays
	}
	attempts := 1
	if canReplay && isRetryableCLIRequest(method, idemKey) {
		attempts += len(delays)
	}

	var lastErr error
	for attempt := 0; attempt < attempts; attempt++ {
		if attempt > 0 {
			time.Sleep(delays[attempt-1])
		}
		var reqBody io.Reader
		if bodyBytes != nil {
			reqBody = bytes.NewReader(bodyBytes)
		} else if attempt == 0 {
			reqBody = r
		}
		req, err := http.NewRequest(method, "http://unix"+path, reqBody)
		if err != nil {
			return 0, nil, err
		}
		req.Header.Set("Authorization", "Bearer "+c.driverToken)
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		if idemKey != "" {
			req.Header.Set("Idempotency-Key", idemKey)
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		out, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		_ = resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if (resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable) && attempt+1 < attempts {
			lastErr = fmt.Errorf("capability proxy status %d", resp.StatusCode)
			continue
		}
		return resp.StatusCode, out, nil
	}
	return 0, nil, lastErr
}

// Upload streams a local file as a multipart attachment.
func (c *Client) Upload(filePath string) (int, []byte, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return 0, nil, err
	}
	defer f.Close()

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		defer pw.Close()
		base := filepath.Base(filePath)
		ct := mime.TypeByExtension(filepath.Ext(base))
		if ct == "" {
			ct = "application/octet-stream"
		}
		h := make(textproto.MIMEHeader)
		escaped := strings.NewReplacer("\\", "\\\\", `"`, `\"`).Replace(base)
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="%s"`, escaped))
		h.Set("Content-Type", ct)
		part, err := mw.CreatePart(h)
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		if _, err := io.Copy(part, f); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		_ = mw.Close()
	}()
	return c.do(http.MethodPost, "/attachments", pr, mw.FormDataContentType())
}

// Download saves an attachment into the agent workspace and returns its path.
func (c *Client) Download(attachmentID string) (string, error) {
	status, raw, err := c.do(http.MethodGet, "/attachments/"+attachmentID, nil, "")
	if err != nil {
		return "", err
	}
	if e, _ := responseError(status, raw); e != nil {
		return "", e
	}
	workDir := os.Getenv("SUMI_ATTACHMENT_DIR")
	if workDir == "" {
		workDir = "attachments"
	}
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(workDir, attachmentID)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return "", err
	}
	return path, nil
}

// uploadAll uploads each path (with bounded concurrency for multiple files) and returns
// attachment IDs in input order.
func (c *Client) uploadAll(paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	uploadOne := func(p string) (string, error) {
		status, raw, err := c.Upload(p)
		if err != nil {
			return "", err
		}
		if e, _ := responseError(status, raw); e != nil {
			e.Message = "upload " + filepath.Base(p) + ": " + e.Message
			return "", e
		}
		var parsed struct {
			Attachment struct {
				ID string `json:"id"`
			} `json:"attachment"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil || parsed.Attachment.ID == "" {
			return "", fmt.Errorf("upload %s returned no attachment id", filepath.Base(p))
		}
		return parsed.Attachment.ID, nil
	}
	if len(paths) == 1 {
		id, err := uploadOne(paths[0])
		if err != nil {
			return nil, err
		}
		return []string{id}, nil
	}
	ids := make([]string, len(paths))
	errs := make([]error, len(paths))
	sem := make(chan struct{}, min(cliBatchConcurrency, len(paths)))
	var wg sync.WaitGroup
	for i, p := range paths {
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int, path string) {
			defer wg.Done()
			defer func() { <-sem }()
			ids[idx], errs[idx] = uploadOne(path)
		}(i, p)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	return ids, nil
}

type batchItemResult struct {
	Target string         `json:"target"`
	OK     bool           `json:"ok"`
	Data   any            `json:"data,omitempty"`
	Error  *EnvelopeError `json:"error,omitempty"`
}

func (c *Client) callData(method, path string, body any) (any, *EnvelopeError) {
	status, raw, err := c.Do(method, path, body)
	if err != nil {
		return nil, localError(codeUnavailable, err)
	}
	if e, _ := responseError(status, raw); e != nil {
		return nil, e
	}
	var parsed any
	_ = json.Unmarshal(raw, &parsed)
	return parsed, nil
}

// runBatch executes fn across items with bounded concurrency, preserving input order.
func runBatch(items []string, fn func(item string) (any, *EnvelopeError)) ([]batchItemResult, int, int) {
	results := make([]batchItemResult, len(items))
	sem := make(chan struct{}, min(cliBatchConcurrency, len(items)))
	var wg sync.WaitGroup
	for i, item := range items {
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int, target string) {
			defer wg.Done()
			defer func() { <-sem }()
			data, e := fn(target)
			if e != nil {
				results[idx] = batchItemResult{Target: target, OK: false, Error: e}
				return
			}
			results[idx] = batchItemResult{Target: target, OK: true, Data: data}
		}(i, item)
	}
	wg.Wait()
	succeeded, failed := 0, 0
	for _, r := range results {
		if r.OK {
			succeeded++
		} else {
			failed++
		}
	}
	return results, succeeded, failed
}

// Run executes an Agent CLI command via cobra and writes a single JSON envelope to stdout.
func Run(args []string, stdout io.Writer) int {
	exitCode := 0
	root := &cobra.Command{
		Use:           "sumi",
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	root.SetOut(stdout)
	root.SetErr(io.Discard)

	fail := func(e *EnvelopeError, data any) error {
		exitCode = 1
		writeEnvelope(stdout, false, data, e)
		return e
	}
	call := func(method, path string, body any) error {
		c, err := NewFromEnv()
		if err != nil {
			return fail(localError(codeUnauthenticated, err), nil)
		}
		status, raw, err := c.Do(method, path, body)
		if err != nil {
			return fail(localError(codeUnavailable, err), nil)
		}
		if e, data := responseError(status, raw); e != nil {
			return fail(e, data)
		}
		var parsed any
		_ = json.Unmarshal(raw, &parsed)
		writeEnvelope(stdout, true, parsed, nil)
		return nil
	}
	writeBatch := func(items []string, fn func(item string) (any, *EnvelopeError)) error {
		results, succeeded, failed := runBatch(items, fn)
		data := map[string]any{
			"results":   results,
			"succeeded": succeeded,
			"failed":    failed,
		}
		if failed > 0 {
			return fail(&EnvelopeError{
				Code:    codeBatchFailed,
				Message: fmt.Sprintf("%d of %d items failed", failed, len(items)),
				Hint:    hintFor(codeBatchFailed),
			}, data)
		}
		writeEnvelope(stdout, true, data, nil)
		return nil
	}
	// resolveConv maps a user-facing target (`#channel`, `dm:@name`, `thread:<id>`, `task:#N`) to a
	// conversation id, reporting failures as envelope errors.
	resolveConv := func(target string) (string, error) {
		c, err := NewFromEnv()
		if err != nil {
			return "", fail(localError(codeUnauthenticated, err), nil)
		}
		id, e := resolveTarget(c, target)
		if e != nil {
			return "", fail(e, nil)
		}
		return id, nil
	}

	var inboxFilter string
	inboxCmd := &cobra.Command{
		Use:   "inbox",
		Short: "List unread attention items",
		RunE: func(_ *cobra.Command, _ []string) error {
			return call(http.MethodGet, "/inbox?filter="+inboxFilter, nil)
		},
	}
	inboxCmd.Flags().StringVar(&inboxFilter, "filter", "needs_me", "needs_me|unread|all")
	root.AddCommand(inboxCmd)

	root.AddCommand(&cobra.Command{
		Use:   "conversations",
		Short: "List accessible channels and DMs",
		RunE:  func(_ *cobra.Command, _ []string) error { return call(http.MethodGet, "/conversations", nil) },
	})
	spaceCmd := &cobra.Command{Use: "space", Short: "Space-level queries"}
	spaceCmd.AddCommand(&cobra.Command{
		Use:   "members",
		Short: "List space members",
		Args:  cobra.NoArgs,
		RunE:  func(_ *cobra.Command, _ []string) error { return call(http.MethodGet, "/members", nil) },
	})
	root.AddCommand(spaceCmd)

	var readUnread bool
	var readLimit int
	var readAfterSeq, readBeforeSeq int64
	readCmd := &cobra.Command{
		Use:   "read <target>",
		Args:  cobra.ExactArgs(1),
		Short: "Read messages from a conversation (#channel, dm:@name, thread:<id>, task:#N) and advance read_seq (returns latest N unless --unread or --after-seq is set)",
		RunE: func(_ *cobra.Command, a []string) error {
			convID, err := resolveConv(a[0])
			if err != nil {
				return err
			}
			q := fmt.Sprintf("/conversations/%s/messages?limit=%d", convID, readLimit)
			if readUnread {
				q += "&unread=true"
			}
			if readAfterSeq > 0 {
				q += fmt.Sprintf("&after_seq=%d", readAfterSeq)
			}
			if readBeforeSeq > 0 {
				q += fmt.Sprintf("&before_seq=%d", readBeforeSeq)
			}
			return call(http.MethodGet, q, nil)
		},
	}
	readCmd.Flags().BoolVar(&readUnread, "unread", false, "only unread messages")
	readCmd.Flags().IntVar(&readLimit, "limit", 50, "max messages")
	readCmd.Flags().Int64Var(&readAfterSeq, "after-seq", 0, "read messages after this sequence number (ascending)")
	readCmd.Flags().Int64Var(&readBeforeSeq, "before-seq", 0, "read messages before this sequence number (older page)")
	root.AddCommand(readCmd)

	var sendBody string
	var sendBodyFile string
	var sendReplyTo string
	var sendAttach []string
	var sendRefs []string
	var sendDraft, sendDiscard bool
	sendCmd := &cobra.Command{
		Use:   "send <target>",
		Args:  cobra.ExactArgs(1),
		Short: "Send a message (protected by Freshness Guard; use @name or @all in channels to wake members); --draft resends a held message, --discard-draft drops it",
		RunE: func(cmd *cobra.Command, a []string) error {
			if sendDraft && sendDiscard {
				return fail(localError(codeInvalidArgument, errors.New("--draft and --discard-draft are exclusive")), nil)
			}
			bodyChanged := cmd.Flags().Changed("body")
			bodyFileChanged := cmd.Flags().Changed("body-file")
			if sendDraft || sendDiscard {
				if bodyChanged || bodyFileChanged || len(sendAttach) > 0 || len(sendRefs) > 0 || sendReplyTo != "" {
					return fail(localError(codeInvalidArgument, errors.New("--draft/--discard-draft cannot be combined with --body, --body-file, --attach, --ref or --reply-to")), nil)
				}
			} else {
				if bodyChanged && bodyFileChanged {
					return fail(localError(codeInvalidArgument, errors.New("--body and --body-file are exclusive")), nil)
				}
				if bodyFileChanged {
					loaded, err := readSendBody(sendBodyFile, cmd.InOrStdin())
					if err != nil {
						return fail(localError(codeInvalidArgument, err), nil)
					}
					sendBody = loaded
				} else if bodyChanged {
					sendBody = normalizeSendBody(sendBody)
				} else if loaded, ok, err := readNonTTYStdin(cmd.InOrStdin()); err != nil {
					return fail(localError(codeInvalidArgument, err), nil)
				} else if ok {
					sendBody = loaded
				}
				if strings.TrimSpace(sendBody) == "" {
					return fail(localError(codeInvalidArgument, errors.New("--body, --body-file, or stdin is required (or --draft to resend a held message)")), nil)
				}
			}
			convID, err := resolveConv(a[0])
			if err != nil {
				return err
			}
			if sendDiscard {
				if err := discardDraft(convID); err != nil {
					return fail(localError(codeInvalidArgument, err), nil)
				}
				writeEnvelope(stdout, true, map[string]any{"draft_discarded": true}, nil)
				return nil
			}
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			var d draft
			if sendDraft {
				if d, err = loadDraft(convID); err != nil {
					return fail(localError(codeInvalidArgument, err), nil)
				}
				if d.expired(time.Now()) {
					deleteDraft(convID)
					e := localError(codeInvalidArgument, errors.New("the saved draft expired; read the conversation again and send a fresh --body"))
					return fail(e, map[string]any{"draft_expired": true, "body_markdown": d.BodyMarkdown})
				}
			} else {
				key, err := sendKey(convID, sendReplyTo, sendBody, sendAttach, sendRefs)
				if err != nil {
					return fail(localError(codeInvalidArgument, err), nil)
				}
				ids, err := c.uploadAll(sendAttach)
				if err != nil {
					return fail(asEnvelopeError(err), nil)
				}
				d = draft{ConversationID: convID, ReplyToMessageID: sendReplyTo, BodyMarkdown: sendBody, AttachmentIDs: ids, Refs: sendRefs, IdempotencyKey: key}
			}
			status, raw, err := c.DoWithKey(http.MethodPost, "/conversations/"+d.ConversationID+"/messages", map[string]any{
				"body_markdown":       d.BodyMarkdown,
				"reply_to_message_id": d.ReplyToMessageID,
				"attachment_ids":      d.AttachmentIDs,
				"refs":                d.Refs,
			}, d.IdempotencyKey)
			if err != nil {
				return fail(localError(codeUnavailable, err), nil)
			}
			if e, data := responseError(status, raw); e != nil {
				if e.Code == codeHeld {
					d.SavedAt = time.Now().UTC()
					if replaced, err := saveDraft(d); err == nil {
						if m, ok := data.(map[string]any); ok {
							m["draft_saved"] = true
							m["next_commands"] = heldNextCommands(a[0])
							if replaced != "" {
								m["replaced_draft"] = replaced
							}
						}
						e.Hint = heldDraftHint(a[0])
					} else {
						e.Hint = heldHint(a[0])
					}
				}
				return fail(e, data)
			}
			pending := settleDraftAfterSend(d.ConversationID, d.IdempotencyKey)
			var parsed any
			_ = json.Unmarshal(raw, &parsed)
			if m, ok := parsed.(map[string]any); ok && pending {
				m["draft_pending"] = true
			}
			writeEnvelope(stdout, true, parsed, nil)
			return nil
		},
	}
	sendCmd.Flags().StringVar(&sendBody, "body", "", "message markdown")
	sendCmd.Flags().StringVar(&sendBodyFile, "body-file", "", "read message markdown from file path (or - for stdin)")
	sendCmd.Flags().StringVar(&sendReplyTo, "reply-to", "", "root message id for thread reply")
	sendCmd.Flags().StringArrayVar(&sendAttach, "attach", nil, "local file to upload and attach (repeatable)")
	sendCmd.Flags().StringArrayVar(&sendRefs, "ref", nil, "reference shown above the body: msg:<seq> (this conversation), task:#<n>, artifact:<slug> (repeatable, max 8)")
	sendCmd.Flags().BoolVar(&sendDraft, "draft", false, "resend the draft saved when the last send was held")
	sendCmd.Flags().BoolVar(&sendDiscard, "discard-draft", false, "delete the saved draft for this conversation without sending")
	root.AddCommand(sendCmd)

	var reactRemove bool
	reactCmd := &cobra.Command{
		Use:   "react <message_id> <emoji>...",
		Args:  cobra.MinimumNArgs(2),
		Short: "Add or remove one or more emoji reactions on a message (" + strings.Join(domain.ReactionEmojis, ", ") + ")",
		RunE: func(_ *cobra.Command, a []string) error {
			msgID, emojis := a[0], a[1:]
			for _, emoji := range emojis {
				if err := domain.ValidateReactionEmoji(emoji); err != nil {
					return fail(localError(codeInvalidArgument, err), nil)
				}
			}
			method := http.MethodPut
			if reactRemove {
				method = http.MethodDelete
			}
			if len(emojis) == 1 {
				return call(method, "/messages/"+url.PathEscape(msgID)+"/reactions/"+url.PathEscape(emojis[0]), nil)
			}
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			return writeBatch(emojis, func(emoji string) (any, *EnvelopeError) {
				return c.callData(method, "/messages/"+url.PathEscape(msgID)+"/reactions/"+url.PathEscape(emoji), nil)
			})
		},
	}
	reactCmd.Flags().BoolVar(&reactRemove, "remove", false, "remove your reaction instead of adding it")
	root.AddCommand(reactCmd)

	root.AddCommand(&cobra.Command{
		Use:  "dm <peer_member_id>",
		Args: cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			return call(http.MethodPost, "/dm", map[string]any{"peer_member_id": a[0]})
		},
	})
	setFollow := func(targets []string, following bool) error {
		if len(targets) == 1 {
			convID, err := resolveConv(targets[0])
			if err != nil {
				return err
			}
			return call(http.MethodPut, "/conversations/"+convID+"/follow", map[string]any{"following": following})
		}
		c, err := NewFromEnv()
		if err != nil {
			return fail(localError(codeUnauthenticated, err), nil)
		}
		return writeBatch(targets, func(target string) (any, *EnvelopeError) {
			convID, e := resolveTarget(c, target)
			if e != nil {
				return nil, e
			}
			return c.callData(http.MethodPut, "/conversations/"+convID+"/follow", map[string]any{"following": following})
		})
	}
	root.AddCommand(&cobra.Command{
		Use:   "follow <target>...",
		Short: "Follow one or more conversations",
		Args:  cobra.MinimumNArgs(1),
		RunE:  func(_ *cobra.Command, a []string) error { return setFollow(a, true) },
	})
	root.AddCommand(&cobra.Command{
		Use:   "unfollow <target>...",
		Short: "Unfollow one or more conversations",
		Args:  cobra.MinimumNArgs(1),
		RunE:  func(_ *cobra.Command, a []string) error { return setFollow(a, false) },
	})
	setNotify := func(target, level string) error {
		convID, err := resolveConv(target)
		if err != nil {
			return err
		}
		return call(http.MethodPut, "/conversations/"+convID+"/notify", map[string]any{"level": level})
	}
	root.AddCommand(&cobra.Command{
		Use:   "mute <target>...",
		Short: "Mute one or more conversations",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			if len(a) == 1 {
				return setNotify(a[0], "mute")
			}
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			return writeBatch(a, func(target string) (any, *EnvelopeError) {
				convID, e := resolveTarget(c, target)
				if e != nil {
					return nil, e
				}
				return c.callData(http.MethodPut, "/conversations/"+convID+"/notify", map[string]any{"level": "mute"})
			})
		},
	})
	root.AddCommand(&cobra.Command{
		Use:   "notify <target> all|mentions|mute",
		Args:  cobra.ExactArgs(2),
		Short: "Set your channel notify level; all wakes you on every new message in it",
		RunE: func(_ *cobra.Command, a []string) error {
			switch a[1] {
			case "all", "mentions", "mute":
			default:
				return fail(localError(codeInvalidArgument, errors.New("level must be all, mentions or mute")), nil)
			}
			return setNotify(a[0], a[1])
		},
	})

	root.AddCommand(&cobra.Command{
		Use:   "attachment <attachment_id>...",
		Args:  cobra.MinimumNArgs(1),
		Short: "Download one or more attachments to the current workspace",
		RunE: func(_ *cobra.Command, a []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			if len(a) == 1 {
				path, err := c.Download(a[0])
				if err != nil {
					return fail(asEnvelopeError(err), nil)
				}
				writeEnvelope(stdout, true, map[string]string{"path": path}, nil)
				return nil
			}
			return writeBatch(a, func(attID string) (any, *EnvelopeError) {
				path, err := c.Download(attID)
				if err != nil {
					return nil, asEnvelopeError(err)
				}
				return map[string]string{"path": path}, nil
			})
		},
	})

	// Task subcommands
	resolveTaskArg := func(raw string) (string, error) {
		c, err := NewFromEnv()
		if err != nil {
			return "", fail(localError(codeUnauthenticated, err), nil)
		}
		id, e := resolveTaskID(c, raw)
		if e != nil {
			return "", fail(e, nil)
		}
		return id, nil
	}
	taskCmd := &cobra.Command{Use: "task", Short: "Manage tasks"}
	taskCmd.AddCommand(&cobra.Command{
		Use:   "show <task_id|#N>...",
		Short: "Show one or more tasks",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			if len(a) == 1 {
				id, err := resolveTaskArg(a[0])
				if err != nil {
					return err
				}
				return call(http.MethodGet, "/tasks/"+id, nil)
			}
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			return writeBatch(a, func(raw string) (any, *EnvelopeError) {
				id, e := resolveTaskID(c, raw)
				if e != nil {
					return nil, e
				}
				return c.callData(http.MethodGet, "/tasks/"+id, nil)
			})
		},
	})
	var taskStatusFilter, taskAssigneeFilter string
	var taskListMine bool
	taskListCmd := &cobra.Command{
		Use: "list",
		RunE: func(_ *cobra.Command, _ []string) error {
			assignee := strings.TrimSpace(taskAssigneeFilter)
			if taskListMine {
				assignee = "mine"
			} else if assignee != "" {
				c, err := NewFromEnv()
				if err != nil {
					return fail(localError(codeUnauthenticated, err), nil)
				}
				resolved, e := resolveMemberRef(c, assignee)
				if e != nil {
					return fail(e, nil)
				}
				if resolved == "@me" {
					assignee = "mine"
				} else {
					assignee = resolved
				}
			}
			return call(http.MethodGet, fmt.Sprintf("/tasks?status=%s&assignee=%s", url.QueryEscape(taskStatusFilter), url.QueryEscape(assignee)), nil)
		},
	}
	taskListCmd.Flags().StringVar(&taskStatusFilter, "status", "active", "status filter")
	taskListCmd.Flags().StringVar(&taskAssigneeFilter, "assignee", "", "assignee filter (@me, @name, mine, or member_id)")
	taskListCmd.Flags().BoolVar(&taskListMine, "mine", false, "only tasks assigned to you (shorthand for --assignee mine)")
	taskCmd.AddCommand(taskListCmd)

	var tcChannel, tcSource, tcTitle, tcDesc, tcAssignee, tcStatus string
	taskCreateCmd := &cobra.Command{
		Use: "create",
		RunE: func(_ *cobra.Command, _ []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			channelID := tcChannel
			if channelID != "" {
				resolved, e := resolveTarget(c, channelID)
				if e != nil {
					return fail(e, nil)
				}
				channelID = resolved
			}
			assigneeID := tcAssignee
			if assigneeID != "" {
				resolved, e := resolveMemberRef(c, assigneeID)
				if e != nil {
					return fail(e, nil)
				}
				assigneeID = resolved
			}
			payload := map[string]any{
				"channel_id":         channelID,
				"source_message_id":  tcSource,
				"title":              tcTitle,
				"description":        tcDesc,
				"assignee_member_id": assigneeID,
			}
			if strings.TrimSpace(tcStatus) != "" {
				payload["status"] = strings.TrimSpace(tcStatus)
			}
			data, e := c.callData(http.MethodPost, "/tasks", payload)
			if e != nil {
				return fail(e, data)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	taskCreateCmd.Flags().StringVar(&tcChannel, "channel", "", "channel target (#channel) or conversation id")
	taskCreateCmd.Flags().StringVar(&tcSource, "source", "", "source_message_id")
	taskCreateCmd.Flags().StringVar(&tcTitle, "title", "", "title")
	taskCreateCmd.Flags().StringVar(&tcDesc, "description", "", "description")
	taskCreateCmd.Flags().StringVar(&tcAssignee, "assignee", "", "assignee (@me, @name, or member_id; @me starts in_progress by default)")
	taskCreateCmd.Flags().StringVar(&tcStatus, "status", "", "initial status (todo|in_progress; defaults to in_progress when --assignee @me)")
	taskCmd.AddCommand(taskCreateCmd)

	taskAction := func(action string, args []string) error {
		if len(args) == 1 {
			id, err := resolveTaskArg(args[0])
			if err != nil {
				return err
			}
			return call(http.MethodPost, "/tasks/"+id+"/"+action, nil)
		}
		c, err := NewFromEnv()
		if err != nil {
			return fail(localError(codeUnauthenticated, err), nil)
		}
		return writeBatch(args, func(raw string) (any, *EnvelopeError) {
			id, e := resolveTaskID(c, raw)
			if e != nil {
				return nil, e
			}
			return c.callData(http.MethodPost, "/tasks/"+id+"/"+action, nil)
		})
	}
	taskCmd.AddCommand(&cobra.Command{
		Use:   "claim <task_id|#N>...",
		Short: "Claim one or more tasks",
		Args:  cobra.MinimumNArgs(1),
		RunE:  func(_ *cobra.Command, a []string) error { return taskAction("claim", a) },
	})
	taskCmd.AddCommand(&cobra.Command{
		Use:   "unclaim <task_id|#N>...",
		Short: "Unclaim one or more tasks",
		Args:  cobra.MinimumNArgs(1),
		RunE:  func(_ *cobra.Command, a []string) error { return taskAction("unclaim", a) },
	})

	var assignTo, assignReason string
	var assignRev int64
	taskAssignCmd := &cobra.Command{
		Use:   "assign <task_id|#N>...",
		Short: "Assign one or more tasks to a member (@me, @name, or member_id)",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			toID := assignTo
			if toID != "" {
				resolved, e := resolveMemberRef(c, toID)
				if e != nil {
					return fail(e, nil)
				}
				toID = resolved
			}
			payload := map[string]any{
				"assignee_member_id": toID,
				"reason":             assignReason,
				"expected_revision":  assignRev,
			}
			if len(a) == 1 {
				id, e := resolveTaskID(c, a[0])
				if e != nil {
					return fail(e, nil)
				}
				data, e := c.callData(http.MethodPost, "/tasks/"+id+"/assign", payload)
				if e != nil {
					return fail(e, data)
				}
				writeEnvelope(stdout, true, data, nil)
				return nil
			}
			return writeBatch(a, func(raw string) (any, *EnvelopeError) {
				id, e := resolveTaskID(c, raw)
				if e != nil {
					return nil, e
				}
				return c.callData(http.MethodPost, "/tasks/"+id+"/assign", payload)
			})
		},
	}
	taskAssignCmd.Flags().StringVar(&assignTo, "to", "", "assignee (@me, @name, or member_id)")
	taskAssignCmd.Flags().StringVar(&assignReason, "reason", "", "handoff reason")
	taskAssignCmd.Flags().Int64Var(&assignRev, "expected-revision", 0, "expected revision")
	taskCmd.AddCommand(taskAssignCmd)

	var statusComment, statusCommentFile string
	taskStatusCmd := &cobra.Command{
		Use:   "status <task_id|#N>... <status>",
		Short: "Update status for one or more tasks (optionally posting a comment in each task)",
		Args:  cobra.MinimumNArgs(2),
		RunE: func(cmd *cobra.Command, a []string) error {
			commentChanged := cmd.Flags().Changed("comment")
			commentFileChanged := cmd.Flags().Changed("comment-file")
			if commentChanged && commentFileChanged {
				return fail(localError(codeInvalidArgument, errors.New("pass either --comment or --comment-file, not both")), nil)
			}
			comment := statusComment
			if commentFileChanged {
				loaded, err := readSendBody(statusCommentFile, cmd.InOrStdin())
				if err != nil {
					return fail(localError(codeInvalidArgument, err), nil)
				}
				comment = loaded
			} else if commentChanged {
				comment = normalizeSendBody(comment)
			}
			comment = strings.TrimSpace(comment)

			statusVal := a[len(a)-1]
			targets := a[:len(a)-1]

			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}

			applyOne := func(raw string) (any, *EnvelopeError) {
				id, e := resolveTaskID(c, raw)
				if e != nil {
					return nil, e
				}
				data, e := c.callData(http.MethodPut, "/tasks/"+id+"/status", map[string]any{"status": statusVal})
				if e != nil {
					return data, e
				}
				if comment == "" {
					return data, nil
				}
				convID := ""
				if m, ok := data.(map[string]any); ok {
					if tmap, ok := m["task"].(map[string]any); ok {
						if cid, ok := tmap["conversation_id"].(string); ok {
							convID = cid
						}
					}
				}
				if convID == "" {
					cid, ce := materializeTaskConversation(c, id)
					if ce != nil {
						return data, ce
					}
					convID = cid
				}
				msgData, me := c.callData(http.MethodPost, "/conversations/"+convID+"/messages", map[string]any{
					"body_markdown": comment,
				})
				if me != nil {
					return map[string]any{"task_result": data, "comment_error": msgData}, me
				}
				out := map[string]any{"comment": msgData}
				if m, ok := data.(map[string]any); ok {
					for k, v := range m {
						out[k] = v
					}
				}
				return out, nil
			}

			if len(targets) == 1 {
				data, e := applyOne(targets[0])
				if e != nil {
					return fail(e, data)
				}
				writeEnvelope(stdout, true, data, nil)
				return nil
			}
			return writeBatch(targets, applyOne)
		},
	}
	taskStatusCmd.Flags().StringVar(&statusComment, "comment", "", "optional markdown update posted to each task conversation after status change")
	taskStatusCmd.Flags().StringVar(&statusCommentFile, "comment-file", "", "read optional --comment markdown from file path (or - for stdin)")
	taskCmd.AddCommand(taskStatusCmd)

	var amendTitle, amendDesc string
	var amendRev int64
	taskAmendCmd := &cobra.Command{
		Use:  "amend <task_id|#N>",
		Args: cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			id, err := resolveTaskArg(a[0])
			if err != nil {
				return err
			}
			payload := map[string]any{"expected_revision": amendRev}
			if amendTitle != "" {
				payload["title"] = amendTitle
			}
			if amendDesc != "" {
				payload["description"] = amendDesc
			}
			return call(http.MethodPatch, "/tasks/"+id, payload)
		},
	}
	taskAmendCmd.Flags().StringVar(&amendTitle, "title", "", "new title")
	taskAmendCmd.Flags().StringVar(&amendDesc, "description", "", "new description")
	taskAmendCmd.Flags().Int64Var(&amendRev, "expected-revision", 0, "expected revision")
	taskCmd.AddCommand(taskAmendCmd)
	root.AddCommand(taskCmd)

	// Agent subcommands
	agentCmd := &cobra.Command{Use: "agent", Short: "Manage agents"}
	var agName, agRole, agDriver, agSrcConv, agProvider, agBaseURL, agModel string
	var agAgyModel, agAgyEffort string
	var agCodexModel, agCodexEffort string
	var agClaudeModel, agClaudeEffort string
	var agContextWindow int
	var agCommand []string
	agentCreateCmd := &cobra.Command{
		Use: "create",
		RunE: func(_ *cobra.Command, _ []string) error {
			// api_key is never accepted on argv to keep secrets out of process listings.
			cfg := map[string]any{}
			switch agDriver {
			case "acp":
				if agProvider != "" {
					cfg["provider"] = agProvider
				}
				if cmd := parseCLIArgv(agCommand); len(cmd) > 0 {
					cfg["command"] = cmd
				}
				if agAgyModel != "" {
					cfg["agy_model"] = agAgyModel
				}
				if agAgyEffort != "" {
					cfg["agy_effort"] = agAgyEffort
				}
				if agCodexModel != "" {
					cfg["codex_model"] = agCodexModel
				}
				if agCodexEffort != "" {
					cfg["codex_effort"] = agCodexEffort
				}
				if agClaudeModel != "" {
					cfg["claude_model"] = agClaudeModel
				}
				if agClaudeEffort != "" {
					cfg["claude_effort"] = agClaudeEffort
				}
				if agContextWindow > 0 {
					cfg["context_window"] = agContextWindow
				}
			default:
				cfg["base_url"] = agBaseURL
				cfg["model"] = agModel
			}
			sourceConv := agSrcConv
			if sourceConv != "" {
				resolved, err := resolveConv(sourceConv)
				if err != nil {
					return err
				}
				sourceConv = resolved
			}
			return call(http.MethodPost, "/agents", map[string]any{
				"display_name":           agName,
				"role_text":              agRole,
				"driver_kind":            agDriver,
				"driver_config":          cfg,
				"source_conversation_id": sourceConv,
			})
		},
	}
	agentCreateCmd.Flags().StringVar(&agName, "name", "", "display_name (auto-assigned from the name pool when omitted)")
	agentCreateCmd.Flags().StringVar(&agRole, "role", "", "role text")
	agentCreateCmd.Flags().StringVar(&agDriver, "driver", "builtin", "builtin|acp")
	agentCreateCmd.Flags().StringVar(&agProvider, "provider", "", "acp provider: pi|codex|claude|agy")
	agentCreateCmd.Flags().StringArrayVar(&agCommand, "command", nil, "acp launch command (repeatable or space-separated)")
	agentCreateCmd.Flags().StringVar(&agAgyModel, "agy-model", "", "acp/agy model slug (e.g. gemini-4-hydrogen)")
	agentCreateCmd.Flags().StringVar(&agAgyEffort, "agy-effort", "", "acp/agy thinking effort: low|medium|high|xhigh|max")
	agentCreateCmd.Flags().StringVar(&agCodexModel, "codex-model", "", "acp/codex model override (e.g. gpt-5.4)")
	agentCreateCmd.Flags().StringVar(&agCodexEffort, "codex-effort", "", "acp/codex reasoning effort: none|minimal|low|medium|high|xhigh")
	agentCreateCmd.Flags().StringVar(&agClaudeModel, "claude-model", "", "acp/claude model override (e.g. sonnet, opus, claude-opus-4-6)")
	agentCreateCmd.Flags().StringVar(&agClaudeEffort, "claude-effort", "", "acp/claude thinking effort: low|medium|high|xhigh|max")
	agentCreateCmd.Flags().IntVar(&agContextWindow, "context-window", 0, "acp context window override in tokens")
	agentCreateCmd.Flags().StringVar(&agBaseURL, "base-url", "", "builtin OpenAI-compatible base URL")
	agentCreateCmd.Flags().StringVar(&agModel, "model", "", "builtin model")
	agentCreateCmd.Flags().StringVar(&agSrcConv, "source-conversation", "", "optional conversation id")
	agentCmd.AddCommand(agentCreateCmd)
	root.AddCommand(agentCmd)

	// Channel subcommands
	chCmd := &cobra.Command{Use: "channel", Short: "Manage channels"}
	var chSlug, chKind, chTopic, chSrcConv string
	var chMembers []string
	chCreateCmd := &cobra.Command{
		Use: "create",
		RunE: func(_ *cobra.Command, _ []string) error {
			sourceConv := chSrcConv
			if sourceConv != "" {
				resolved, err := resolveConv(sourceConv)
				if err != nil {
					return err
				}
				sourceConv = resolved
			}
			return call(http.MethodPost, "/channels", map[string]any{
				"slug":                   chSlug,
				"kind":                   chKind,
				"topic":                  chTopic,
				"member_ids":             chMembers,
				"source_conversation_id": sourceConv,
			})
		},
	}
	chCreateCmd.Flags().StringVar(&chSlug, "slug", "", "channel slug")
	chCreateCmd.Flags().StringVar(&chKind, "kind", "public", "public|private")
	chCreateCmd.Flags().StringVar(&chTopic, "topic", "", "topic")
	chCreateCmd.Flags().StringSliceVar(&chMembers, "member", nil, "initial member ids to add (repeatable or comma-separated)")
	chCreateCmd.Flags().StringVar(&chSrcConv, "source-conversation", "", "optional conversation id")
	chCmd.AddCommand(chCreateCmd)

	chCmd.AddCommand(&cobra.Command{
		Use:   "members <target>",
		Short: "List who is in a channel",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, a []string) error {
			convID, err := resolveConv(a[0])
			if err != nil {
				return err
			}
			return call(http.MethodGet, "/conversations/"+convID+"/members", nil)
		},
	})
	chCmd.AddCommand(&cobra.Command{
		Use:   "invite <target> <member_id>...",
		Short: "Add one or more members to a channel (needs channel.manage_members)",
		Args:  cobra.MinimumNArgs(2),
		RunE: func(_ *cobra.Command, a []string) error {
			convID, err := resolveConv(a[0])
			if err != nil {
				return err
			}
			members := a[1:]
			if len(members) == 1 {
				return call(http.MethodPost, "/conversations/"+convID+"/members", map[string]any{"member_id": members[0]})
			}
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			return writeBatch(members, func(memberID string) (any, *EnvelopeError) {
				return c.callData(http.MethodPost, "/conversations/"+convID+"/members", map[string]any{"member_id": memberID})
			})
		},
	})
	chCmd.AddCommand(&cobra.Command{
		Use:   "remove <target> <member_id>...",
		Short: "Remove one or more members from a channel (needs channel.manage_members, or yourself)",
		Args:  cobra.MinimumNArgs(2),
		RunE: func(_ *cobra.Command, a []string) error {
			convID, err := resolveConv(a[0])
			if err != nil {
				return err
			}
			members := a[1:]
			if len(members) == 1 {
				return call(http.MethodDelete, "/conversations/"+convID+"/members/"+members[0], nil)
			}
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			return writeBatch(members, func(memberID string) (any, *EnvelopeError) {
				return c.callData(http.MethodDelete, "/conversations/"+convID+"/members/"+memberID, nil)
			})
		},
	})
	root.AddCommand(chCmd)
	root.AddCommand(newArtifactCommand(stdout, fail))
	root.AddCommand(newSearchCommand(stdout, fail))
	root.AddCommand(newScheduleCommand(stdout, fail))
	root.AddCommand(newMeetingCommand(stdout, fail))

	// Local bootstrap: sign in, ensure Space, pair this machine, write desktop config.
	var pairOpts pair.Options
	pairCmd := &cobra.Command{
		Use:   "pair",
		Short: "Pair this computer and write the desktop config",
		RunE: func(cmd *cobra.Command, _ []string) error {
			root, err := datadir.Root()
			if err != nil {
				return fail(localError(codeInternal, err), nil)
			}
			if pairOpts.ConfigPath == "" {
				pairOpts.ConfigPath = datadir.ConfigPath(root)
			}
			if pairOpts.DataDir == "" {
				pairOpts.DataDir = root
			}
			norm := pairOpts.ServerURL
			if norm == "" {
				norm = "http://127.0.0.1:8087"
			}
			pairOpts.ServerURL = norm
			res, err := pair.Run(pairOpts)
			if err != nil {
				return fail(localError(codeUnavailable, err), nil)
			}
			writeEnvelope(stdout, true, res, nil)
			fmt.Fprintln(cmd.ErrOrStderr(), "computer paired; start the desktop app with `make app`")
			return nil
		},
	}
	pairCmd.Flags().StringVar(&pairOpts.ServerURL, "server", "http://127.0.0.1:8087", "Sumi server URL")
	pairCmd.Flags().StringVar(&pairOpts.Email, "email", "", "account email")
	pairCmd.Flags().StringVar(&pairOpts.Password, "password", "", "account password")
	pairCmd.Flags().StringVar(&pairOpts.DisplayName, "display-name", "", "display name for a new account")
	pairCmd.Flags().StringVar(&pairOpts.SpaceSlug, "space", "studio", "space slug")
	pairCmd.Flags().StringVar(&pairOpts.SpaceName, "space-name", "", "space name when creating it")
	pairCmd.Flags().StringVar(&pairOpts.ConfigPath, "config", "", "desktop config path (default ~/.sumi/desktop.json)")
	pairCmd.Flags().StringVar(&pairOpts.DataDir, "data-dir", "", "desktop data directory (default ~/.sumi)")
	_ = pairCmd.MarkFlagRequired("email")
	_ = pairCmd.MarkFlagRequired("password")
	root.AddCommand(pairCmd)

	root.AddCommand(newAdminCommand(stdout, fail))

	root.SetArgs(args)
	if err := root.Execute(); err != nil && exitCode == 0 {
		exitCode = 2
		writeEnvelope(stdout, false, nil, localError(codeInvalidArgument, err))
	}
	return exitCode
}

func parseCLIArgv(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	if len(raw) > 1 {
		return raw
	}
	return strings.Fields(raw[0])
}

func writeEnvelope(w io.Writer, ok bool, data any, e *EnvelopeError) {
	env := map[string]any{"ok": ok}
	if data != nil {
		env["data"] = data
	}
	if e != nil {
		env["error"] = e
	}
	_ = json.NewEncoder(w).Encode(env)
}
