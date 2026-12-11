//go:build !darwin

package main

import "context"

func detectSystemHTTPProxy(context.Context) string {
	return ""
}
