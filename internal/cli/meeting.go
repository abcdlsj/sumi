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

func newMeetingCommand(stdout io.Writer, fail func(*EnvelopeError, any) error) *cobra.Command {
	cmd := &cobra.Command{Use: "meeting", Short: "Read live meeting transcripts"}

	var afterSeq int64
	var limit int
	readCmd := &cobra.Command{
		Use:   "read <meeting_id|thread:<id>>",
		Short: "Read a meeting's transcript segments after --after-seq (works while it is still recording)",
		Args:  cobra.ExactArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			id := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(args[0]), targetThread))
			if id == "" {
				return fail(localError(codeInvalidArgument, fmt.Errorf("meeting id or thread:<id> is required")), nil)
			}
			client, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			q := url.Values{}
			if afterSeq > 0 {
				q.Set("after_seq", strconv.FormatInt(afterSeq, 10))
			}
			if limit > 0 {
				q.Set("limit", strconv.Itoa(limit))
			}
			path := "/meetings/" + url.PathEscape(id)
			if len(q) > 0 {
				path += "?" + q.Encode()
			}
			data, e := client.callData(http.MethodGet, path, nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	readCmd.Flags().Int64Var(&afterSeq, "after-seq", 0, "only segments after this seq (pass the last seq you read)")
	readCmd.Flags().IntVar(&limit, "limit", 0, "max segments (default 500, max 1000)")
	cmd.AddCommand(readCmd)
	return cmd
}
