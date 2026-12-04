package cli

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

func newSearchCommand(stdout io.Writer, fail func(*EnvelopeError, any) error) *cobra.Command {
	var inTarget string
	var scope string
	var limit int

	cmd := &cobra.Command{
		Use:   "search <query>",
		Short: "Search visible messages and artifacts in this space",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			query := strings.TrimSpace(strings.Join(args, " "))
			if query == "" {
				return fail(localError(codeInvalidArgument, fmt.Errorf("search query cannot be empty")), nil)
			}
			sc := strings.TrimSpace(strings.ToLower(scope))
			if sc == "" {
				sc = "all"
			}
			if sc != "all" && sc != "messages" && sc != "artifacts" {
				return fail(localError(codeInvalidArgument, fmt.Errorf("scope must be one of: all, messages, artifacts")), nil)
			}

			c, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}

			q := url.Values{}
			q.Set("q", query)
			q.Set("scope", sc)
			if limit > 0 {
				q.Set("limit", strconv.Itoa(limit))
			}
			if strings.TrimSpace(inTarget) != "" {
				convID, e := resolveTarget(c, strings.TrimSpace(inTarget))
				if e != nil {
					return fail(e, nil)
				}
				q.Set("conversation_id", convID)
			}

			data, e := c.callData(http.MethodGet, "/search?"+q.Encode(), nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}

	cmd.Flags().StringVar(&inTarget, "in", "", "Limit search to a conversation target (#channel, dm:@name, thread:<id>, task:#N, artifact:<slug>)")
	cmd.Flags().StringVar(&scope, "scope", "all", "Search scope: all, messages, or artifacts")
	cmd.Flags().IntVar(&limit, "limit", 20, "Maximum hits per section (1-50)")
	return cmd
}
