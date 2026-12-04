package cli

import (
	"fmt"
	"io"
	"os"
	"strings"
)

// readSendBody loads message markdown from a file path or stdin ("-").
func readSendBody(path string, stdin io.Reader) (string, error) {
	if path == "-" {
		raw, err := io.ReadAll(stdin)
		if err != nil {
			return "", fmt.Errorf("read --body-file from stdin: %w", err)
		}
		return string(raw), nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read --body-file %q: %w", path, err)
	}
	return string(raw), nil
}

// readNonTTYStdin reads message markdown from stdin when stdin is piped or a heredoc
// (not an interactive TTY / character device like /dev/tty or /dev/null).
func readNonTTYStdin(stdin io.Reader) (string, bool, error) {
	if stdin == nil {
		return "", false, nil
	}
	if f, ok := stdin.(*os.File); ok {
		fi, err := f.Stat()
		if err != nil {
			return "", false, nil
		}
		if fi.Mode()&os.ModeCharDevice != 0 {
			return "", false, nil
		}
	}
	raw, err := io.ReadAll(stdin)
	if err != nil {
		return "", true, fmt.Errorf("read message body from stdin: %w", err)
	}
	return string(raw), true, nil
}

// normalizeSendBody conservatively restores literal "\n" sequences (often passed
// unintentionally via shell quotes in --body) into real newlines when the message
// contains no actual newlines and exhibits clear multiline/markdown structure
// outside inline code spans. Code spans (`...`) and escaped `\\n` are preserved.
func normalizeSendBody(s string) string {
	if s == "" || strings.ContainsRune(s, '\n') || !strings.Contains(s, `\n`) {
		return s
	}

	type segment struct {
		text string
		code bool
	}

	// Split s into alternating prose and backtick code spans.
	var segs []segment
	n := len(s)
	i := 0
	proseStart := 0
	for i < n {
		if s[i] != '`' {
			i++
			continue
		}
		ticks := 0
		for i+ticks < n && s[i+ticks] == '`' {
			ticks++
		}
		closeIdx := findClosingBackticks(s, i+ticks, ticks)
		if closeIdx < 0 {
			i += ticks
			continue
		}
		if i > proseStart {
			segs = append(segs, segment{text: s[proseStart:i], code: false})
		}
		segs = append(segs, segment{text: s[i : closeIdx+ticks], code: true})
		i = closeIdx + ticks
		proseStart = i
	}
	if proseStart < n {
		segs = append(segs, segment{text: s[proseStart:], code: false})
	}

	// Count unescaped literal \n in prose and detect strong multiline signals.
	proseLiteralNewlines := 0
	strongSignal := false
	for _, seg := range segs {
		if seg.code {
			continue
		}
		cnt, sig := scanLiteralNewlines(seg.text)
		proseLiteralNewlines += cnt
		if sig {
			strongSignal = true
		}
	}

	if !strongSignal && proseLiteralNewlines < 2 {
		return s
	}

	var out strings.Builder
	out.Grow(len(s))
	for _, seg := range segs {
		if seg.code {
			out.WriteString(seg.text)
		} else {
			out.WriteString(replaceLiteralNewlines(seg.text))
		}
	}
	return out.String()
}

func findClosingBackticks(s string, start, count int) int {
	n := len(s)
	for i := start; i < n; {
		if s[i] != '`' {
			i++
			continue
		}
		run := 0
		for i+run < n && s[i+run] == '`' {
			run++
		}
		if run == count {
			return i
		}
		i += run
	}
	return -1
}

// isUnescapedBackslash reports whether s[idx] == '\\' is preceded by an even number of backslashes.
func isUnescapedBackslash(s string, idx int) bool {
	bs := 0
	for j := idx - 1; j >= 0 && s[j] == '\\'; j-- {
		bs++
	}
	return bs%2 == 0
}

func scanLiteralNewlines(s string) (count int, strongSignal bool) {
	n := len(s)
	for i := 0; i+1 < n; i++ {
		if s[i] == '\\' && s[i+1] == 'n' && isUnescapedBackslash(s, i) {
			count++
			// Check strong markdown/paragraph signals around this \n.
			if i > 0 && s[i-1] == '|' {
				strongSignal = true
			}
			after := i + 2
			if after < n {
				switch {
				case strings.HasPrefix(s[after:], `\n`):
					strongSignal = true
				case s[after] == '|' || s[after] == '#':
					strongSignal = true
				case strings.HasPrefix(s[after:], "- ") || strings.HasPrefix(s[after:], "* ") || strings.HasPrefix(s[after:], "> "):
					strongSignal = true
				case isOrderedListStart(s[after:]):
					strongSignal = true
				}
			}
			i++ // skip 'n'
		}
	}
	return count, strongSignal
}

func isOrderedListStart(s string) bool {
	j := 0
	for j < len(s) && s[j] >= '0' && s[j] <= '9' {
		j++
	}
	return j > 0 && j+1 < len(s) && s[j] == '.' && s[j+1] == ' '
}

func replaceLiteralNewlines(s string) string {
	var out strings.Builder
	out.Grow(len(s))
	n := len(s)
	for i := 0; i < n; i++ {
		if i+3 < n && s[i] == '\\' && s[i+1] == 'r' && s[i+2] == '\\' && s[i+3] == 'n' && isUnescapedBackslash(s, i) {
			out.WriteByte('\n')
			i += 3
			continue
		}
		if i+1 < n && s[i] == '\\' && s[i+1] == 'n' && isUnescapedBackslash(s, i) {
			out.WriteByte('\n')
			i++
			continue
		}
		out.WriteByte(s[i])
	}
	return out.String()
}
