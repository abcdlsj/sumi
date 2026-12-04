package server

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSessionCookieAutoSecure(t *testing.T) {
	s := &Server{cfg: Config{SecureCookies: false}}

	tests := []struct {
		name       string
		tls        bool
		xfp        string
		cfgSecure  bool
		wantSecure bool
	}{
		{name: "plain http", wantSecure: false},
		{name: "direct tls", tls: true, wantSecure: true},
		{name: "forwarded https", xfp: "https", wantSecure: true},
		{name: "forwarded https list", xfp: "https, http", wantSecure: true},
		{name: "forwarded http", xfp: "http", wantSecure: false},
		{name: "forced config secure", cfgSecure: true, wantSecure: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			s.cfg.SecureCookies = tc.cfgSecure
			req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
			if tc.tls {
				req.TLS = &tls.ConnectionState{}
			}
			if tc.xfp != "" {
				req.Header.Set("X-Forwarded-Proto", tc.xfp)
			}
			rec := httptest.NewRecorder()
			s.setSessionCookie(rec, req, "tok-123")
			cookies := rec.Result().Cookies()
			if len(cookies) != 1 {
				t.Fatalf("expected 1 cookie, got %d", len(cookies))
			}
			if cookies[0].Secure != tc.wantSecure {
				t.Fatalf("Secure = %v, want %v", cookies[0].Secure, tc.wantSecure)
			}
		})
	}
}
