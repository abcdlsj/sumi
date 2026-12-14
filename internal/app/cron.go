package app

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// CronSchedule represents a parsed 5-field cron expression (minute hour dom month dow)
// or a fixed-interval "@every <duration>" schedule.
type CronSchedule struct {
	every  time.Duration
	minute [60]bool
	hour   [24]bool
	dom    [32]bool // 1..31
	month  [13]bool // 1..12
	dow    [7]bool  // 0..6 (0=Sunday)
	domAny bool
	dowAny bool
}

// ParseCron parses a standard 5-field cron expression or macro (@hourly, @daily, @weekly, @every 30m).
func ParseCron(raw string) (*CronSchedule, error) {
	expr := strings.TrimSpace(raw)
	if expr == "" {
		return nil, fmt.Errorf("cron expression is required")
	}
	lower := strings.ToLower(expr)
	switch lower {
	case "@hourly":
		expr = "0 * * * *"
	case "@daily", "@midnight":
		expr = "0 0 * * *"
	case "@weekly":
		expr = "0 0 * * 0"
	default:
		if strings.HasPrefix(lower, "@every ") {
			durStr := strings.TrimSpace(expr[len("@every "):])
			d, err := time.ParseDuration(durStr)
			if err != nil || d < time.Minute {
				return nil, fmt.Errorf("@every duration must be at least 1m (e.g. @every 30m, @every 2h)")
			}
			if d > 31*24*time.Hour {
				return nil, fmt.Errorf("@every duration must be at most 744h")
			}
			return &CronSchedule{every: d}, nil
		}
	}

	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return nil, fmt.Errorf("cron expression must have 5 fields (minute hour day month weekday) or @hourly/@daily/@weekly/@every")
	}

	var s CronSchedule
	if err := parseCronField(fields[0], 0, 59, s.minute[:]); err != nil {
		return nil, fmt.Errorf("minute field: %w", err)
	}
	if err := parseCronField(fields[1], 0, 23, s.hour[:]); err != nil {
		return nil, fmt.Errorf("hour field: %w", err)
	}
	s.domAny = fields[2] == "*"
	if err := parseCronField(fields[2], 1, 31, s.dom[:]); err != nil {
		return nil, fmt.Errorf("day-of-month field: %w", err)
	}
	if err := parseCronField(fields[3], 1, 12, s.month[:]); err != nil {
		return nil, fmt.Errorf("month field: %w", err)
	}
	s.dowAny = fields[4] == "*"
	if err := parseCronDOW(fields[4], s.dow[:]); err != nil {
		return nil, fmt.Errorf("day-of-week field: %w", err)
	}
	return &s, nil
}

func parseCronDOW(field string, dst []bool) error {
	// Allow 7 as an alias for 0 (Sunday).
	var tmp [8]bool
	if err := parseCronField(field, 0, 7, tmp[:]); err != nil {
		return err
	}
	for i := 0; i < 7; i++ {
		dst[i] = tmp[i]
	}
	if tmp[7] {
		dst[0] = true
	}
	return nil
}

func parseCronField(field string, minVal, maxVal int, dst []bool) error {
	parts := strings.Split(field, ",")
	matched := false
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			return fmt.Errorf("empty token in %q", field)
		}
		step := 1
		rangePart := part
		if idx := strings.IndexByte(part, '/'); idx >= 0 {
			rangePart = part[:idx]
			stepStr := part[idx+1:]
			n, err := strconv.Atoi(stepStr)
			if err != nil || n <= 0 {
				return fmt.Errorf("invalid step %q", part)
			}
			step = n
		}
		var start, end int
		switch {
		case rangePart == "*":
			start, end = minVal, maxVal
		case strings.Contains(rangePart, "-"):
			bounds := strings.SplitN(rangePart, "-", 2)
			a, err1 := strconv.Atoi(bounds[0])
			b, err2 := strconv.Atoi(bounds[1])
			if err1 != nil || err2 != nil || a < minVal || b > maxVal || a > b {
				return fmt.Errorf("invalid range %q (expected %d-%d)", part, minVal, maxVal)
			}
			start, end = a, b
		default:
			v, err := strconv.Atoi(rangePart)
			if err != nil || v < minVal || v > maxVal {
				return fmt.Errorf("value %q out of bounds (%d-%d)", part, minVal, maxVal)
			}
			start = v
			if strings.Contains(part, "/") {
				end = maxVal
			} else {
				end = v
			}
		}
		for v := start; v <= end; v += step {
			dst[v] = true
			matched = true
		}
	}
	if !matched {
		return fmt.Errorf("no values matched %q", field)
	}
	return nil
}

// Next returns the first scheduled time strictly after `after` in `loc` (converted to UTC).
func (s *CronSchedule) Next(after time.Time, loc *time.Location) (time.Time, error) {
	if loc == nil {
		loc = time.UTC
	}
	if s.every > 0 {
		return after.UTC().Add(s.every).Truncate(time.Second), nil
	}
	t := after.In(loc).Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(4, 0, 0)
	for t.Before(limit) {
		if !s.month[int(t.Month())] {
			t = time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, loc)
			continue
		}
		dayMatch := s.matchesDay(t)
		if !dayMatch {
			t = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, loc)
			continue
		}
		if !s.hour[t.Hour()] {
			t = time.Date(t.Year(), t.Month(), t.Day(), t.Hour()+1, 0, 0, 0, loc)
			continue
		}
		if !s.minute[t.Minute()] {
			t = t.Add(time.Minute)
			continue
		}
		return t.UTC(), nil
	}
	return time.Time{}, fmt.Errorf("no matching schedule time found within 4 years")
}

func (s *CronSchedule) matchesDay(t time.Time) bool {
	domOK := s.dom[t.Day()]
	dowOK := s.dow[int(t.Weekday())]
	if s.domAny && s.dowAny {
		return true
	}
	if s.domAny {
		return dowOK
	}
	if s.dowAny {
		return domOK
	}
	return domOK || dowOK
}
