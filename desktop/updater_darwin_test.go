//go:build darwin

package main

import (
	"os/exec"
	"slices"
	"strings"
	"testing"
)

func TestCleanRelaunchEnv(t *testing.T) {
	in := []string{
		"PATH=/usr/bin:/bin",
		"LaunchInstanceID=E2375E07-627B-4720-8E25-BD7DA8B776C6",
		"HOME=/Users/test",
		"XPC_SERVICE_NAME=application.com.sumi.desktop.123.456",
		"__CFBundleIdentifier=com.sumi.desktop",
		"USER=test",
	}
	got := cleanRelaunchEnv(in)
	want := []string{
		"PATH=/usr/bin:/bin",
		"HOME=/Users/test",
		"USER=test",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("cleanRelaunchEnv() = %v, want %v", got, want)
	}
}

func TestUpdaterDarwinScriptsValidShellSyntax(t *testing.T) {
	for name, script := range map[string]string{
		"apply":    updaterApplyScript,
		"relaunch": updaterRelaunchScript,
	} {
		t.Run(name, func(t *testing.T) {
			cmd := exec.Command("/bin/sh", "-n")
			cmd.Stdin = strings.NewReader(script)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%s script failed /bin/sh -n: %v\n%s", name, err, string(out))
			}
		})
	}
}
