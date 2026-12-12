package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/spf13/cobra"
)

type artifactRef struct {
	ID             string `json:"id"`
	Slug           string `json:"slug"`
	ConversationID string `json:"conversation_id"`
}

func resolveArtifactTarget(c *Client, slugOrID string) (string, *EnvelopeError) {
	if slugOrID == "" {
		return "", localError(codeInvalidArgument, fmt.Errorf("artifact target needs a slug or id: `artifact:<slug>`"))
	}
	status, raw, err := c.Do(http.MethodGet, "/artifacts/"+url.PathEscape(slugOrID), nil)
	if err != nil {
		return "", localError(codeUnavailable, err)
	}
	if e, _ := responseError(status, raw); e != nil {
		return "", e
	}
	var out struct {
		Artifact artifactRef `json:"artifact"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Artifact.ID == "" {
		return "", targetNotFound(fmt.Sprintf("no artifact `%s` in this space", slugOrID))
	}
	if out.Artifact.ConversationID != "" {
		return out.Artifact.ConversationID, nil
	}
	return materializeArtifactConversation(c, out.Artifact.ID)
}

func materializeArtifactConversation(c *Client, artifactID string) (string, *EnvelopeError) {
	status, raw, err := c.Do(http.MethodPost, "/artifacts/"+url.PathEscape(artifactID)+"/conversation", nil)
	if err != nil {
		return "", localError(codeUnavailable, err)
	}
	if e, _ := responseError(status, raw); e != nil {
		return "", e
	}
	var out struct {
		Artifact artifactRef `json:"artifact"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Artifact.ConversationID == "" {
		return "", localError(codeInternal, fmt.Errorf("server did not return artifact conversation_id"))
	}
	return out.Artifact.ConversationID, nil
}

func resolveArtifactBody(bodyFlag, bodyFile string, stdin io.Reader) (string, bool, *EnvelopeError) {
	if bodyFlag != "" && bodyFile != "" {
		return "", false, localError(codeInvalidArgument, fmt.Errorf("pass either --body or --body-file, not both"))
	}
	if bodyFile != "" {
		raw, err := readSendBody(bodyFile, stdin)
		if err != nil {
			return "", false, localError(codeInvalidArgument, err)
		}
		return raw, true, nil
	}
	if bodyFlag != "" {
		return normalizeSendBody(bodyFlag), true, nil
	}
	if piped, ok, err := readNonTTYStdin(stdin); err != nil {
		return "", false, localError(codeInvalidArgument, err)
	} else if ok {
		return piped, true, nil
	}
	return "", false, nil
}

func newArtifactCommand(stdout io.Writer, fail func(*EnvelopeError, any) error) *cobra.Command {
	artCmd := &cobra.Command{Use: "artifact", Short: "Create, read, update, pin, and share Space artifacts"}

	// sumi artifact list
	var listPinned bool
	var listChannel, listQuery string
	listCmd := &cobra.Command{
		Use:   "list",
		Short: "List artifacts visible in this space",
		RunE: func(_ *cobra.Command, _ []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			q := url.Values{}
			if listPinned {
				q.Set("pinned", "1")
			}
			if strings.TrimSpace(listChannel) != "" {
				chID, e := resolveChannel(c, strings.TrimPrefix(strings.TrimSpace(listChannel), "#"))
				if e != nil {
					return fail(e, nil)
				}
				q.Set("channel_id", chID)
			}
			if strings.TrimSpace(listQuery) != "" {
				q.Set("q", strings.TrimSpace(listQuery))
			}
			path := "/artifacts"
			if enc := q.Encode(); enc != "" {
				path += "?" + enc
			}
			data, e := c.callData(http.MethodGet, path, nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	listCmd.Flags().BoolVar(&listPinned, "pinned", false, "only list pinned artifacts")
	listCmd.Flags().StringVar(&listChannel, "channel", "", "filter by channel slug (e.g. #general)")
	listCmd.Flags().StringVar(&listQuery, "query", "", "filter by title, slug, summary, or author")
	artCmd.AddCommand(listCmd)

	// sumi artifact read <slug|id> [--version N]
	var readVersion int64
	readCmd := &cobra.Command{
		Use:   "read <slug|id>",
		Short: "Read an artifact (or a specific historical version)",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			path := "/artifacts/" + url.PathEscape(args[0])
			if readVersion > 0 {
				path = fmt.Sprintf("/artifacts/%s/revisions/%d", url.PathEscape(args[0]), readVersion)
			}
			data, e := c.callData(http.MethodGet, path, nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	readCmd.Flags().Int64Var(&readVersion, "version", 0, "read a specific revision number")
	artCmd.AddCommand(readCmd)

	// sumi artifact revisions <slug|id>
	revsCmd := &cobra.Command{
		Use:   "revisions <slug|id>",
		Short: "List revision history of an artifact",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			data, e := c.callData(http.MethodGet, "/artifacts/"+url.PathEscape(args[0])+"/revisions", nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	artCmd.AddCommand(revsCmd)

	// sumi artifact create
	var createTitle, createSlug, createSummary, createChannel, createBody, createBodyFile, createShare, createIntro string
	var createPinned bool
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create a new Space artifact (reads markdown body from --body, --body-file, or stdin)",
		RunE: func(cmd *cobra.Command, _ []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			body, _, e := resolveArtifactBody(createBody, createBodyFile, cmd.InOrStdin())
			if e != nil {
				return fail(e, nil)
			}
			payload := map[string]any{
				"title":         createTitle,
				"slug":          createSlug,
				"summary":       createSummary,
				"body_markdown": body,
				"pinned":        createPinned,
			}
			if strings.TrimSpace(createChannel) != "" {
				chID, e := resolveChannel(c, strings.TrimPrefix(strings.TrimSpace(createChannel), "#"))
				if e != nil {
					return fail(e, nil)
				}
				payload["channel_id"] = chID
			}
			data, e := c.callData(http.MethodPost, "/artifacts", payload)
			if e != nil {
				return fail(e, nil)
			}
			if strings.TrimSpace(createShare) != "" {
				convID, e := resolveTarget(c, createShare)
				if e != nil {
					return fail(e, data)
				}
				if m, ok := data.(map[string]any); ok {
					if artMap, ok := m["artifact"].(map[string]any); ok {
						if artID, ok := artMap["id"].(string); ok && artID != "" {
							shareData, se := c.callData(http.MethodPost, "/artifacts/"+url.PathEscape(artID)+"/share", map[string]any{
								"conversation_id": convID,
								"body_markdown":   normalizeSendBody(createIntro),
							})
							if se != nil {
								return fail(se, data)
							}
							m["shared"] = shareData
						}
					}
				}
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	createCmd.Flags().StringVar(&createTitle, "title", "", "artifact title (required)")
	createCmd.Flags().StringVar(&createSlug, "slug", "", "unique slug (optional; derived from title)")
	createCmd.Flags().StringVar(&createSummary, "summary", "", "short one-line summary")
	createCmd.Flags().StringVar(&createChannel, "channel", "", "associate with channel slug (optional; omit for space-wide)")
	createCmd.Flags().BoolVar(&createPinned, "pinned", false, "pin artifact to space directory")
	createCmd.Flags().StringVar(&createBody, "body", "", "markdown body")
	createCmd.Flags().StringVar(&createBodyFile, "body-file", "", "read markdown body from file or '-' for stdin")
	createCmd.Flags().StringVar(&createShare, "share", "", "also share a reference card into target conversation (e.g. #general)")
	createCmd.Flags().StringVar(&createIntro, "intro", "", "optional intro message when used with --share")
	_ = createCmd.MarkFlagRequired("title")
	artCmd.AddCommand(createCmd)

	// sumi artifact update <slug|id>
	var updTitle, updSummary, updNote, updBody, updBodyFile, updShare, updIntro string
	var updExpected int64
	updateCmd := &cobra.Command{
		Use:   "update <slug|id>",
		Short: "Update an artifact, creating a new revision",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			payload := map[string]any{}
			if cmd.Flags().Changed("title") {
				payload["title"] = updTitle
			}
			if cmd.Flags().Changed("summary") {
				payload["summary"] = updSummary
			}
			if updNote != "" {
				payload["change_note"] = updNote
			}
			if updExpected > 0 {
				payload["expected_version"] = updExpected
			}
			body, hasBody, e := resolveArtifactBody(updBody, updBodyFile, cmd.InOrStdin())
			if e != nil {
				return fail(e, nil)
			}
			if hasBody {
				payload["body_markdown"] = body
			}
			if len(payload) == 0 {
				return fail(localError(codeInvalidArgument, fmt.Errorf("provide --title, --summary, --body, --body-file, or stdin")), nil)
			}
			data, e := c.callData(http.MethodPatch, "/artifacts/"+url.PathEscape(args[0]), payload)
			if e != nil {
				return fail(e, nil)
			}
			if strings.TrimSpace(updShare) != "" {
				convID, e := resolveTarget(c, updShare)
				if e != nil {
					return fail(e, data)
				}
				shareData, se := c.callData(http.MethodPost, "/artifacts/"+url.PathEscape(args[0])+"/share", map[string]any{
					"conversation_id": convID,
					"body_markdown":   normalizeSendBody(updIntro),
				})
				if se != nil {
					return fail(se, data)
				}
				if m, ok := data.(map[string]any); ok {
					m["shared"] = shareData
				}
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	updateCmd.Flags().StringVar(&updTitle, "title", "", "new title")
	updateCmd.Flags().StringVar(&updSummary, "summary", "", "new one-line summary")
	updateCmd.Flags().StringVar(&updNote, "note", "", "one-line change note for this revision")
	updateCmd.Flags().Int64Var(&updExpected, "version", 0, "expected current version (optimistic concurrency guard)")
	updateCmd.Flags().StringVar(&updBody, "body", "", "new markdown body")
	updateCmd.Flags().StringVar(&updBodyFile, "body-file", "", "read new markdown body from file or '-' for stdin")
	updateCmd.Flags().StringVar(&updShare, "share", "", "also post a reference card into target conversation")
	updateCmd.Flags().StringVar(&updIntro, "intro", "", "optional intro message when used with --share")
	artCmd.AddCommand(updateCmd)

	// sumi artifact edit <slug|id>
	var editOld, editNew, editFile, editNote, editShare, editIntro string
	var editReplaceAll bool
	var editExpected int64
	editCmd := &cobra.Command{
		Use:   "edit <slug|id>",
		Short: "Apply partial search-and-replace edits to an artifact without rewriting the whole body",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			var edits []map[string]any
			if cmd.Flags().Changed("old") || cmd.Flags().Changed("new") {
				if editFile != "" {
					return fail(localError(codeInvalidArgument, fmt.Errorf("use either --old/--new or --edits-file, not both")), nil)
				}
				if editOld == "" {
					return fail(localError(codeInvalidArgument, fmt.Errorf("--old is required when editing inline")), nil)
				}
				edits = []map[string]any{{
					"old_text":    editOld,
					"new_text":    editNew,
					"replace_all": editReplaceAll,
				}}
			} else {
				raw, hasRaw, e := resolveArtifactBody("", editFile, cmd.InOrStdin())
				if e != nil {
					return fail(e, nil)
				}
				if !hasRaw || strings.TrimSpace(raw) == "" {
					return fail(localError(codeInvalidArgument, fmt.Errorf("provide --old/--new, --edits-file, or JSON edits on stdin")), nil)
				}
				trimmed := strings.TrimSpace(raw)
				if strings.HasPrefix(trimmed, "[") {
					if err := json.Unmarshal([]byte(trimmed), &edits); err != nil {
						return fail(localError(codeInvalidArgument, fmt.Errorf("parse edits JSON array: %w", err)), nil)
					}
				} else {
					var single map[string]any
					if err := json.Unmarshal([]byte(trimmed), &single); err != nil {
						return fail(localError(codeInvalidArgument, fmt.Errorf("parse edits JSON: %w", err)), nil)
					}
					edits = []map[string]any{single}
				}
			}
			if len(edits) == 0 {
				return fail(localError(codeInvalidArgument, fmt.Errorf("edits list cannot be empty")), nil)
			}
			payload := map[string]any{"edits": edits}
			if editNote != "" {
				payload["change_note"] = editNote
			}
			if editExpected > 0 {
				payload["expected_version"] = editExpected
			}
			data, e := c.callData(http.MethodPatch, "/artifacts/"+url.PathEscape(args[0]), payload)
			if e != nil {
				return fail(e, nil)
			}
			if strings.TrimSpace(editShare) != "" {
				convID, e := resolveTarget(c, editShare)
				if e != nil {
					return fail(e, data)
				}
				shareData, se := c.callData(http.MethodPost, "/artifacts/"+url.PathEscape(args[0])+"/share", map[string]any{
					"conversation_id": convID,
					"body_markdown":   normalizeSendBody(editIntro),
				})
				if se != nil {
					return fail(se, data)
				}
				if m, ok := data.(map[string]any); ok {
					m["shared"] = shareData
				}
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	editCmd.Flags().StringVar(&editOld, "old", "", "exact text to find in the artifact body")
	editCmd.Flags().StringVar(&editNew, "new", "", "replacement text (empty deletes --old)")
	editCmd.Flags().BoolVar(&editReplaceAll, "replace-all", false, "replace every occurrence of --old")
	editCmd.Flags().StringVar(&editFile, "edits-file", "", "JSON file (or '-' for stdin) with [{\"old_text\":\"...\",\"new_text\":\"...\"}]")
	editCmd.Flags().StringVar(&editNote, "note", "", "one-line change note for this revision")
	editCmd.Flags().Int64Var(&editExpected, "version", 0, "expected current version (optimistic concurrency guard)")
	editCmd.Flags().StringVar(&editShare, "share", "", "also post a reference card into target conversation")
	editCmd.Flags().StringVar(&editIntro, "intro", "", "optional intro message when used with --share")
	artCmd.AddCommand(editCmd)

	// sumi artifact annotations <slug|id> [--status open|resolved|all]
	var annStatus string
	annsCmd := &cobra.Command{
		Use:   "annotations <slug|id>",
		Short: "List inline annotations on an artifact",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			path := "/artifacts/" + url.PathEscape(args[0]) + "/annotations"
			if strings.TrimSpace(annStatus) != "" {
				path += "?status=" + url.QueryEscape(strings.TrimSpace(annStatus))
			}
			data, e := c.callData(http.MethodGet, path, nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	annsCmd.Flags().StringVar(&annStatus, "status", "open", "filter annotations: open, resolved, or all")
	artCmd.AddCommand(annsCmd)

	// sumi artifact annotate <slug|id> --quote "..." [--body "..."]
	var annQuote, annPrefix, annSuffix, annBody, annBodyFile string
	annCmd := &cobra.Command{
		Use:   "annotate <slug|id>",
		Short: "Add an inline annotation anchored to a passage in an artifact",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			body, hasBody, e := resolveArtifactBody(annBody, annBodyFile, cmd.InOrStdin())
			if e != nil {
				return fail(e, nil)
			}
			if !hasBody || strings.TrimSpace(body) == "" {
				return fail(localError(codeInvalidArgument, fmt.Errorf("provide annotation comment via --body, --body-file, or stdin")), nil)
			}
			data, e := c.callData(http.MethodPost, "/artifacts/"+url.PathEscape(args[0])+"/annotations", map[string]any{
				"quote":         annQuote,
				"prefix":        annPrefix,
				"suffix":        annSuffix,
				"body_markdown": body,
			})
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	annCmd.Flags().StringVar(&annQuote, "quote", "", "exact passage from the artifact to annotate (required)")
	annCmd.Flags().StringVar(&annPrefix, "prefix", "", "optional text immediately before --quote for disambiguation")
	annCmd.Flags().StringVar(&annSuffix, "suffix", "", "optional text immediately after --quote for disambiguation")
	annCmd.Flags().StringVar(&annBody, "body", "", "annotation comment markdown")
	annCmd.Flags().StringVar(&annBodyFile, "body-file", "", "read annotation comment from file or '-' for stdin")
	_ = annCmd.MarkFlagRequired("quote")
	artCmd.AddCommand(annCmd)

	// sumi artifact resolve <slug|id> <message_id>... [--reopen]
	var annReopen bool
	resolveCmd := &cobra.Command{
		Use:   "resolve <slug|id> <message_id>...",
		Short: "Mark one or more inline annotations on an artifact as resolved (or --reopen)",
		Args:  cobra.MinimumNArgs(2),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			artRef := url.PathEscape(args[0])
			msgIDs := args[1:]
			payload := map[string]any{"resolved": !annReopen}
			if len(msgIDs) == 1 {
				data, e := c.callData(http.MethodPatch, "/artifacts/"+artRef+"/annotations/"+url.PathEscape(msgIDs[0]), payload)
				if e != nil {
					return fail(e, nil)
				}
				writeEnvelope(stdout, true, data, nil)
				return nil
			}
			results := make([]map[string]any, 0, len(msgIDs))
			allOK := true
			for _, id := range msgIDs {
				data, e := c.callData(http.MethodPatch, "/artifacts/"+artRef+"/annotations/"+url.PathEscape(id), payload)
				if e != nil {
					allOK = false
					results = append(results, map[string]any{"target": id, "ok": false, "error": e})
				} else {
					results = append(results, map[string]any{"target": id, "ok": true, "data": data})
				}
			}
			writeEnvelope(stdout, allOK, map[string]any{"results": results}, nil)
			return nil
		},
	}
	resolveCmd.Flags().BoolVar(&annReopen, "reopen", false, "reopen the annotation instead of resolving it")
	artCmd.AddCommand(resolveCmd)

	// sumi artifact pin / unpin
	pinCmd := &cobra.Command{
		Use:   "pin <slug|id>",
		Short: "Pin an artifact to the space directory",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			data, e := c.callData(http.MethodPatch, "/artifacts/"+url.PathEscape(args[0]), map[string]any{"pinned": true})
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	unpinCmd := &cobra.Command{
		Use:   "unpin <slug|id>",
		Short: "Unpin an artifact",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			data, e := c.callData(http.MethodPatch, "/artifacts/"+url.PathEscape(args[0]), map[string]any{"pinned": false})
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	artCmd.AddCommand(pinCmd, unpinCmd)

	// sumi artifact share <slug|id> <target> [--body <intro>]
	var shareBody string
	shareCmd := &cobra.Command{
		Use:   "share <slug|id> <target>",
		Short: "Post an inline artifact reference card into a conversation",
		Args:  cobra.ExactArgs(2),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			convID, e := resolveTarget(c, args[1])
			if e != nil {
				return fail(e, nil)
			}
			data, e := c.callData(http.MethodPost, "/artifacts/"+url.PathEscape(args[0])+"/share", map[string]any{
				"conversation_id": convID,
				"body_markdown":   normalizeSendBody(shareBody),
			})
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	shareCmd.Flags().StringVar(&shareBody, "body", "", "optional intro message above the artifact card")
	artCmd.AddCommand(shareCmd)

	// sumi artifact delete <slug|id>
	delCmd := &cobra.Command{
		Use:   "delete <slug|id>",
		Short: "Delete an artifact (creator or space admin)",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			data, e := c.callData(http.MethodDelete, "/artifacts/"+url.PathEscape(args[0]), nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	artCmd.AddCommand(delCmd)

	return artCmd
}
