package webui

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io/fs"
	"sync"
)

//go:embed all:assets
var embedded embed.FS

var (
	hashOnce sync.Once
	hashVal  string
)

// FS returns the built Web UI copied into assets/dist by `make build` or `make desktop`,
// falling back to a placeholder page so plain `go build` / `go test` always succeeds.
func FS() fs.FS {
	if dist, err := fs.Sub(embedded, "assets/dist"); err == nil {
		if _, statErr := fs.Stat(dist, "index.html"); statErr == nil {
			return dist
		}
	}
	placeholder, err := fs.Sub(embedded, "assets")
	if err != nil {
		panic("embedded webui assets missing: " + err.Error())
	}
	return placeholder
}

// Hash returns a short content hash of the embedded index.html so connected
// clients can detect when the server has upgraded to a newer Web UI bundle.
func Hash() string {
	hashOnce.Do(func() {
		data, err := fs.ReadFile(FS(), "index.html")
		if err != nil || len(data) == 0 {
			return
		}
		sum := sha256.Sum256(data)
		hashVal = hex.EncodeToString(sum[:6])
	})
	return hashVal
}
