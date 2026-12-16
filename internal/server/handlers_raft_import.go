package server

import (
	"bytes"
	"io"
	"net/http"
	"strings"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/domain"
)

const raftExportMaxUploadBytes = 64 << 20 // 64 MiB

func (s *Server) handlePreviewRaftImport(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var in app.RaftImportPreviewInput
	ct := strings.ToLower(r.Header.Get("Content-Type"))

	if strings.HasPrefix(ct, "multipart/form-data") {
		r.Body = http.MaxBytesReader(w, r.Body, raftExportMaxUploadBytes+1024*1024)
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			writeError(w, domain.WrapError(domain.CodeInvalidArgument, "parse multipart form", err))
			return
		}
		if r.MultipartForm != nil {
			defer r.MultipartForm.RemoveAll()
		}
		in.ComputerID = strings.TrimSpace(r.FormValue("computer_id"))
		in.RaftHome = strings.TrimSpace(r.FormValue("raft_home"))

		file, _, err := r.FormFile("export_zip")
		if err == nil {
			defer file.Close()
			raw, readErr := io.ReadAll(io.LimitReader(file, raftExportMaxUploadBytes+1))
			if readErr != nil {
				writeError(w, domain.WrapError(domain.CodeInvalidArgument, "read export_zip", readErr))
				return
			}
			if int64(len(raw)) > raftExportMaxUploadBytes {
				writeError(w, domain.NewError(domain.CodeInvalidArgument, "export zip exceeds 64 MiB limit"))
				return
			}
			in.ZipReader = bytes.NewReader(raw)
			in.ZipSize = int64(len(raw))
		} else if err != http.ErrMissingFile {
			writeError(w, domain.WrapError(domain.CodeInvalidArgument, "read export_zip field", err))
			return
		}
	} else {
		var body struct {
			ComputerID string `json:"computer_id"`
			RaftHome   string `json:"raft_home"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeError(w, err)
			return
		}
		in.ComputerID = strings.TrimSpace(body.ComputerID)
		in.RaftHome = strings.TrimSpace(body.RaftHome)
	}

	res, err := s.svc.PreviewRaftImport(r.Context(), actor, in)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleExecuteRaftImport(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body app.RaftImportExecuteInput
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	res, err := s.svc.ExecuteRaftImport(r.Context(), actor, body)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
