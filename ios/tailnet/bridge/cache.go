package bridge

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxCacheEntryBytes = 10 << 20 // 10 MiB per asset
	maxCacheTotalBytes = 32 << 20 // 32 MiB total disk cache
)

type cachedAssetMeta struct {
	TargetOrigin string `json:"target_origin"`
	Path         string `json:"path"`
	ContentType  string `json:"content_type,omitempty"`
	ETag         string `json:"etag,omitempty"`
	CacheControl string `json:"cache_control,omitempty"`
	Immutable    bool   `json:"immutable,omitempty"`
	Size         int    `json:"size"`
	UpdatedAt    int64  `json:"updated_at"`
}

type cachedAsset struct {
	Meta cachedAssetMeta
	Body []byte
}

type assetCache struct {
	dir string

	mu       sync.Mutex
	inFlight map[string]bool
	hits     atomic.Int64
	entries  atomic.Int32
}

func newAssetCache(dir string) (*assetCache, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("cache dir is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	c := &assetCache{
		dir:      dir,
		inFlight: make(map[string]bool),
	}
	c.entries.Store(int32(c.countEntries()))
	return c, nil
}

// isCacheablePath reports whether a GET request path is a static frontend asset
// eligible for disk caching, and whether it is content-hashed (immutable).
// HTML entrypoints ("/" and "/index.html") are intentionally excluded so that
// a server upgrade with new Vite asset hashes can never leave WKWebView booting
// a stale index.html against missing or mismatched JS/CSS bundles.
func isCacheablePath(rawPath string) (cacheable bool, immutable bool) {
	p := strings.TrimSpace(rawPath)
	if p == "" || p == "/" || p == "/index.html" {
		return false, false
	}
	if strings.HasPrefix(p, "/api/") || p == "/api" || strings.HasPrefix(p, "/ws") || strings.HasPrefix(p, "/events") {
		return false, false
	}
	if strings.HasPrefix(p, "/assets/") {
		return true, true
	}
	if strings.HasPrefix(p, "/fonts/") {
		return true, true
	}
	switch p {
	case "/favicon.ico", "/favicon.svg", "/manifest.webmanifest", "/apple-touch-icon.png":
		return true, false
	default:
		return false, false
	}
}

// isSafeToCacheResponse guards against caching compressed bodies (stored without
// Content-Encoding) or SPA index.html fallbacks returned with HTTP 200 for missing
// /assets/* or /fonts/* paths.
func isSafeToCacheResponse(reqPath, contentType, contentEncoding string) bool {
	if strings.TrimSpace(contentEncoding) != "" {
		return false
	}
	p := strings.TrimSpace(reqPath)
	if strings.HasPrefix(p, "/assets/") || strings.HasPrefix(p, "/fonts/") {
		ct := strings.ToLower(strings.TrimSpace(contentType))
		if strings.HasPrefix(ct, "text/html") {
			return false
		}
	}
	return true
}

func normalizeCachePath(rawPath string) string {
	if rawPath == "" || rawPath == "/index.html" {
		return "/"
	}
	return rawPath
}

func cacheKey(targetOrigin, reqPath string) string {
	sum := sha256.Sum256([]byte(targetOrigin + "\x00" + normalizeCachePath(reqPath)))
	return hex.EncodeToString(sum[:16])
}

func (c *assetCache) paths(key string) (metaPath, bodyPath string) {
	return filepath.Join(c.dir, key+".json"), filepath.Join(c.dir, key+".bin")
}

func (c *assetCache) Get(targetOrigin, reqPath string) (*cachedAsset, bool) {
	if c == nil {
		return nil, false
	}
	key := cacheKey(targetOrigin, reqPath)
	metaPath, bodyPath := c.paths(key)

	metaBytes, err := os.ReadFile(metaPath)
	if err != nil {
		return nil, false
	}
	var meta cachedAssetMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return nil, false
	}
	if meta.TargetOrigin != targetOrigin || meta.Path != normalizeCachePath(reqPath) {
		return nil, false
	}
	if !isSafeToCacheResponse(meta.Path, meta.ContentType, "") {
		_ = os.Remove(metaPath)
		_ = os.Remove(bodyPath)
		return nil, false
	}
	body, err := os.ReadFile(bodyPath)
	if err != nil {
		return nil, false
	}
	c.hits.Add(1)
	return &cachedAsset{Meta: meta, Body: body}, true
}

func (c *assetCache) Put(targetOrigin, reqPath string, contentType, etag, cacheControl string, immutable bool, body []byte) error {
	if c == nil || len(body) == 0 || len(body) > maxCacheEntryBytes {
		return nil
	}
	normPath := normalizeCachePath(reqPath)
	key := cacheKey(targetOrigin, normPath)
	metaPath, bodyPath := c.paths(key)

	meta := cachedAssetMeta{
		TargetOrigin: targetOrigin,
		Path:         normPath,
		ContentType:  contentType,
		ETag:         etag,
		CacheControl: cacheControl,
		Immutable:    immutable,
		Size:         len(body),
		UpdatedAt:    time.Now().Unix(),
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return err
	}

	if err := writeFileAtomic(bodyPath, body); err != nil {
		return err
	}
	if err := writeFileAtomic(metaPath, metaBytes); err != nil {
		_ = os.Remove(bodyPath)
		return err
	}

	c.pruneIfNeeded()
	c.entries.Store(int32(c.countEntries()))
	return nil
}

func (c *assetCache) Hits() int64 {
	if c == nil {
		return 0
	}
	return c.hits.Load()
}

func (c *assetCache) Entries() int {
	if c == nil {
		return 0
	}
	return int(c.entries.Load())
}

func (c *assetCache) beginRevalidate(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inFlight[key] {
		return false
	}
	c.inFlight[key] = true
	return true
}

func (c *assetCache) endRevalidate(key string) {
	c.mu.Lock()
	delete(c.inFlight, key)
	c.mu.Unlock()
}

func (c *assetCache) countEntries() int {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			n++
		}
	}
	return n
}

func (c *assetCache) pruneIfNeeded() {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	type item struct {
		key     string
		size    int64
		modTime time.Time
	}
	var items []item
	var total int64
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".bin") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		total += info.Size()
		items = append(items, item{
			key:     strings.TrimSuffix(e.Name(), ".bin"),
			size:    info.Size(),
			modTime: info.ModTime(),
		})
	}
	if total <= maxCacheTotalBytes {
		return
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].modTime.Before(items[j].modTime)
	})
	for _, it := range items {
		if total <= maxCacheTotalBytes {
			break
		}
		metaPath, bodyPath := c.paths(it.key)
		_ = os.Remove(metaPath)
		_ = os.Remove(bodyPath)
		total -= it.size
	}
}

func writeFileAtomic(dst string, data []byte) error {
	dir := filepath.Dir(dst)
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func serveCachedAsset(w http.ResponseWriter, asset *cachedAsset) {
	if asset.Meta.ContentType != "" {
		w.Header().Set("Content-Type", asset.Meta.ContentType)
	}
	if asset.Meta.ETag != "" {
		w.Header().Set("ETag", asset.Meta.ETag)
	}
	if asset.Meta.Immutable {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		// Force WKWebView to ask the loopback proxy on next launch so stale-while-revalidate updates take effect.
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.Header().Set("X-Sumi-Cache", "HIT")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(asset.Body)
}

type cachingReadCloser struct {
	rc       io.ReadCloser
	buf      bytes.Buffer
	maxBytes int
	overflow bool
	done     bool
	onCommit func(body []byte)
}

func newCachingReadCloser(rc io.ReadCloser, maxBytes int, onCommit func(body []byte)) *cachingReadCloser {
	return &cachingReadCloser{
		rc:       rc,
		maxBytes: maxBytes,
		onCommit: onCommit,
	}
}

func (c *cachingReadCloser) Read(p []byte) (int, error) {
	n, err := c.rc.Read(p)
	if n > 0 && !c.overflow {
		if c.buf.Len()+n > c.maxBytes {
			c.overflow = true
			c.buf.Reset()
		} else {
			_, _ = c.buf.Write(p[:n])
		}
	}
	if errors.Is(err, io.EOF) && !c.done {
		c.done = true
		if !c.overflow && c.buf.Len() > 0 && c.onCommit != nil {
			body := append([]byte(nil), c.buf.Bytes()...)
			c.onCommit(body)
		}
	}
	return n, err
}

func (c *cachingReadCloser) Close() error {
	return c.rc.Close()
}
