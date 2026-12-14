package app

import (
	"regexp"
	"strings"
)

// previewRuneLimit bounds every one-line excerpt the server hands to a list
// surface (inbox rows, thread reply previews, channel thread summaries).
const previewRuneLimit = 120

var (
	reFencedCode   = regexp.MustCompile("(?s)```[a-zA-Z0-9_+-]*\\s*\n?(.*?)```")
	reMarkdownImg  = regexp.MustCompile(`!\[([^\]]*)\]\([^)]+\)`)
	reMarkdownLink = regexp.MustCompile(`\[([^\]]+)\]\([^)]+\)`)
	reInlineCode   = regexp.MustCompile("`+([^`]+)`+")
	reBoldStar     = regexp.MustCompile(`\*\*([^*]+)\*\*`)
	reBoldUnder    = regexp.MustCompile(`__([^_]+)__`)
	reStrike       = regexp.MustCompile(`~~([^~]+)~~`)
	reItalicStar   = regexp.MustCompile(`\*([^*\n]+)\*`)
	reLinePrefix   = regexp.MustCompile(`(?m)^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d+\.)[ \t]+)+`)
	reMultiSpace   = regexp.MustCompile(`\s+`)
)

func stripMarkdownForPreview(body string) string {
	s := strings.ReplaceAll(body, "\r\n", "\n")
	s = reFencedCode.ReplaceAllString(s, " $1 ")
	s = reMarkdownImg.ReplaceAllStringFunc(s, func(m string) string {
		sub := reMarkdownImg.FindStringSubmatch(m)
		if len(sub) > 1 && strings.TrimSpace(sub[1]) != "" {
			return sub[1]
		}
		return "[image]"
	})
	s = reMarkdownLink.ReplaceAllString(s, "$1")
	s = reInlineCode.ReplaceAllString(s, "$1")
	s = reLinePrefix.ReplaceAllString(s, "")
	s = reBoldStar.ReplaceAllString(s, "$1")
	s = reBoldUnder.ReplaceAllString(s, "$1")
	s = reStrike.ReplaceAllString(s, "$1")
	s = reItalicStar.ReplaceAllString(s, "$1")
	s = reMultiSpace.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

func previewText(body string) string {
	text := stripMarkdownForPreview(body)
	if r := []rune(text); len(r) > previewRuneLimit {
		text = string(r[:previewRuneLimit]) + "…"
	}
	return text
}
