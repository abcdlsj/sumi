package cli

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// localTimezone resolves the host IANA zone so `--at "YYYY-MM-DD HH:MM"` and cron specs follow the
// machine clock by default instead of UTC.
func localTimezone() string {
	if tz := strings.TrimSpace(os.Getenv("TZ")); tz != "" {
		if _, err := time.LoadLocation(tz); err == nil {
			return tz
		}
	}
	if link, err := os.Readlink("/etc/localtime"); err == nil {
		if i := strings.Index(link, "zoneinfo/"); i >= 0 {
			name := link[i+len("zoneinfo/"):]
			if _, err := time.LoadLocation(name); err == nil {
				return name
			}
		}
	}
	return "UTC"
}

// parseScheduleAt accepts `+30m` / `+2h` offsets, RFC3339, or `YYYY-MM-DD HH:MM[:SS]` in loc.
func parseScheduleAt(raw string, loc *time.Location, now time.Time) (time.Time, error) {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "+") {
		d, err := time.ParseDuration(raw[1:])
		if err != nil || d <= 0 {
			return time.Time{}, fmt.Errorf("invalid --at offset %q (use e.g. +30m, +2h)", raw)
		}
		return now.Add(d), nil
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t, nil
	}
	for _, layout := range []string{"2006-01-02 15:04", "2006-01-02 15:04:05", "2006-01-02T15:04", "2006-01-02T15:04:05"} {
		if t, err := time.ParseInLocation(layout, raw, loc); err == nil {
			return t, nil
		}
	}
	return time.Time{}, fmt.Errorf("invalid --at %q (use +30m, \"YYYY-MM-DD HH:MM\", or RFC3339)", raw)
}

func newScheduleCommand(stdout io.Writer, fail func(*EnvelopeError, any) error) *cobra.Command {
	cmd := &cobra.Command{Use: "schedule", Short: "Schedule reminders or recurring wakes for yourself (Server-timed)"}

	var inTarget, at, cronExpr, tz, name, prompt, promptFile string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create a one-off (--at) or recurring (--cron) schedule; prompt from --prompt, --prompt-file, or stdin",
		RunE: func(c *cobra.Command, _ []string) error {
			if strings.TrimSpace(inTarget) == "" {
				return fail(localError(codeInvalidArgument, fmt.Errorf("--in <target> is required")), nil)
			}
			if (strings.TrimSpace(at) == "") == (strings.TrimSpace(cronExpr) == "") {
				return fail(localError(codeInvalidArgument, fmt.Errorf("pass exactly one of --at or --cron")), nil)
			}
			body, _, e := resolveArtifactBody(prompt, promptFile, c.InOrStdin())
			if e != nil {
				return fail(e, nil)
			}
			if strings.TrimSpace(body) == "" {
				return fail(localError(codeInvalidArgument, fmt.Errorf("prompt is required (--prompt, --prompt-file, or stdin)")), nil)
			}
			zone := strings.TrimSpace(tz)
			if zone == "" {
				zone = localTimezone()
			}
			loc, err := time.LoadLocation(zone)
			if err != nil {
				return fail(localError(codeInvalidArgument, fmt.Errorf("invalid --tz %q", zone)), nil)
			}
			payload := map[string]any{
				"name":            name,
				"timezone":        zone,
				"prompt_markdown": body,
			}
			if strings.TrimSpace(at) != "" {
				t, err := parseScheduleAt(at, loc, time.Now())
				if err != nil {
					return fail(localError(codeInvalidArgument, err), nil)
				}
				payload["run_at"] = t.UTC().Format(time.RFC3339)
			} else {
				payload["cron_expr"] = cronExpr
			}
			client, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			convID, e := resolveTarget(client, inTarget)
			if e != nil {
				return fail(e, nil)
			}
			payload["conversation_id"] = convID
			data, e := client.callData(http.MethodPost, "/schedules", payload)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	}
	createCmd.Flags().StringVar(&inTarget, "in", "", "conversation to wake you in (#channel, dm:@name, thread:<id>, task:#N)")
	createCmd.Flags().StringVar(&at, "at", "", "one-off time: +30m, +2h, \"YYYY-MM-DD HH:MM\" (in --tz), or RFC3339")
	createCmd.Flags().StringVar(&cronExpr, "cron", "", "recurring 5-field cron in --tz, e.g. \"0 10 * * 1-5\" (min gap 5m)")
	createCmd.Flags().StringVar(&tz, "tz", "", "IANA timezone (default: this machine's zone)")
	createCmd.Flags().StringVar(&name, "name", "", "short label (default: start of the prompt)")
	createCmd.Flags().StringVar(&prompt, "prompt", "", "what to tell yourself when it fires")
	createCmd.Flags().StringVar(&promptFile, "prompt-file", "", "read prompt from file or '-' for stdin")
	cmd.AddCommand(createCmd)

	cmd.AddCommand(&cobra.Command{
		Use:   "list",
		Short: "List schedules you created",
		Args:  cobra.NoArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			client, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			data, e := client.callData(http.MethodGet, "/schedules", nil)
			if e != nil {
				return fail(e, nil)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "delete <schedule_id>...",
		Short: "Delete schedules you created",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(_ *cobra.Command, args []string) error {
			client, err := NewFromEnv()
			if err != nil {
				return fail(localError(codeUnauthenticated, err), nil)
			}
			if len(args) == 1 {
				data, e := client.callData(http.MethodDelete, "/schedules/"+args[0], nil)
				if e != nil {
					return fail(e, nil)
				}
				writeEnvelope(stdout, true, data, nil)
				return nil
			}
			results, succeeded, failed := runBatch(args, func(id string) (any, *EnvelopeError) {
				return client.callData(http.MethodDelete, "/schedules/"+id, nil)
			})
			data := map[string]any{"results": results, "succeeded": succeeded, "failed": failed}
			if failed > 0 {
				return fail(&EnvelopeError{
					Code:    codeBatchFailed,
					Message: fmt.Sprintf("%d of %d items failed", failed, len(args)),
					Hint:    hintFor(codeBatchFailed),
				}, data)
			}
			writeEnvelope(stdout, true, data, nil)
			return nil
		},
	})
	return cmd
}
