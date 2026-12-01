package domain

import (
	"strings"
	"testing"
)

func TestValidateChannelSlug(t *testing.T) {
	valid := []string{
		"general",
		"sumi_dev",
		"design-review",
		"a_b-c_1",
		"v2",
		strings.Repeat("a", 32),
	}
	for _, s := range valid {
		if err := ValidateChannelSlug(s); err != nil {
			t.Errorf("ValidateChannelSlug(%q) unexpected error: %v", s, err)
		}
	}

	invalid := []string{
		"",
		"_sumi",
		"sumi_",
		"-sumi",
		"sumi-",
		"sumi__dev",
		"sumi--dev",
		"sumi_-dev",
		"sumi-_dev",
		"Sumi_Dev",
		"sumi dev",
		strings.Repeat("a", 33),
	}
	for _, s := range invalid {
		if err := ValidateChannelSlug(s); err == nil {
			t.Errorf("ValidateChannelSlug(%q) expected error, got nil", s)
		}
	}
}
