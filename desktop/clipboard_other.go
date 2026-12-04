//go:build !darwin

package main

import "errors"

func copyImageToClipboard(_ []byte) error {
	return errors.New("native image clipboard is not supported on this platform")
}
