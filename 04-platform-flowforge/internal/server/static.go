package server

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"net/http"
	"strings"

	"flowforge/internal/i18n"
	"flowforge/web"
)

type staticFile struct {
	data        []byte
	contentType string
	etag        string
}

var contentTypes = map[string]string{
	".html": "text/html; charset=utf-8",
	".js":   "text/javascript; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".svg":  "image/svg+xml",
	".json": "application/json; charset=utf-8",
}

// loadStatic 把内嵌的静态文件读入内存。只有这张表里的路径会被响应，不存在路径拼接。
func loadStatic() map[string]staticFile {
	files := map[string]staticFile{}
	fs.WalkDir(web.Static, "static", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := web.Static.ReadFile(path)
		if err != nil {
			return err
		}
		ext := ""
		if i := strings.LastIndexByte(path, '.'); i >= 0 {
			ext = path[i:]
		}
		ct, ok := contentTypes[ext]
		if !ok {
			ct = "application/octet-stream"
		}
		sum := sha256.Sum256(data)
		files["/"+strings.TrimPrefix(path, "static/")] = staticFile{data: data, contentType: ct, etag: `"` + hex.EncodeToString(sum[:8]) + `"`}
		return nil
	})
	return files
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		s.fail(w, r, i18n.E("method_not_allowed"))
		return
	}
	path := r.URL.Path
	if path == "/" {
		path = "/index.html"
	}
	f, ok := s.static[path]
	if !ok {
		s.fail(w, r, i18n.E("not_found"))
		return
	}
	h := w.Header()
	h.Set("Content-Type", f.contentType)
	h.Set("Cache-Control", "no-cache")
	h.Set("ETag", f.etag)
	if r.Header.Get("If-None-Match") == f.etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Write(f.data)
}
