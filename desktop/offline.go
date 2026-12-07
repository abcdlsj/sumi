package main

import (
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"html/template"
	"net/http"
	"net/url"
	"strings"
)

//go:embed fonts/space-grotesk.woff2
var offlineSpaceGroteskWoff2 []byte

//go:embed fonts/space-mono.woff2
var offlineSpaceMonoWoff2 []byte

var (
	offlineSpaceGroteskB64 = base64.StdEncoding.EncodeToString(offlineSpaceGroteskWoff2)
	offlineSpaceMonoB64    = base64.StdEncoding.EncodeToString(offlineSpaceMonoWoff2)
)

func (c *controlServer) offlineURL(reason string) string {
	if c == nil {
		return ""
	}
	q := url.Values{}
	q.Set("token", c.token)
	if strings.TrimSpace(reason) != "" {
		q.Set("reason", strings.TrimSpace(reason))
	}
	return c.baseURL + "/desktop/offline?" + q.Encode()
}

var offlinePageTmpl = template.Must(template.New("offline").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Sumi — Server Disconnected</title>
<style>
  @font-face {
    font-family: "Space Grotesk";
    src: url("data:font/woff2;base64,{{.SpaceGroteskB64}}") format("woff2");
    font-weight: 300 700;
    font-style: normal;
    font-display: swap;
  }
  @font-face {
    font-family: "Space Mono";
    src: url("data:font/woff2;base64,{{.SpaceMonoB64}}") format("woff2");
    font-weight: 400 700;
    font-style: normal;
    font-display: swap;
  }
  :root {
    --bg: #f7f6f3;
    --card: #ffffff;
    --subtle: #f5f4f1;
    --line: rgba(23, 21, 21, 0.12);
    --line-strong: rgba(23, 21, 21, 0.28);
    --fg: #171515;
    --fg-2: rgba(23, 21, 21, 0.8);
    --fg-3: rgba(23, 21, 21, 0.58);
    --accent: #f0602f;
    --accent-hover: #dc5323;
    --accent-soft: #fde8df;
    --danger: #cf3a1c;
    --danger-soft: #fdebe5;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #151514;
      --card: #1d1d1b;
      --subtle: #262624;
      --line: rgba(250, 250, 245, 0.10);
      --line-strong: rgba(250, 250, 245, 0.22);
      --fg: #e6e6e2;
      --fg-2: rgba(230, 230, 226, 0.78);
      --fg-3: rgba(230, 230, 226, 0.54);
      --accent: #f0602f;
      --accent-hover: #dc5323;
      --accent-soft: rgba(240, 96, 47, 0.16);
      --danger: #f2784b;
      --danger-soft: rgba(242, 120, 75, 0.14);
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    background: var(--bg); color: var(--fg);
    font-family: "Space Grotesk", Arial, "Helvetica Neue", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .dragbar {
    position: fixed; inset: 0 0 auto 0; height: 52px;
    -webkit-app-region: drag;
  }
  .wrap {
    min-height: 100%;
    display: flex; align-items: center; justify-content: center;
    padding: 64px 24px 32px;
  }
  .card {
    width: 100%; max-width: 460px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 16px;
    padding: 28px;
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.16);
  }
  .badge-row {
    display: flex; align-items: center; gap: 12px; margin-bottom: 16px;
  }
  .icon {
    width: 42px; height: 42px; border-radius: 12px;
    background: var(--accent-soft); color: var(--accent);
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  h1 {
    margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.01em;
  }
  .sub {
    margin: 3px 0 0; font-size: 13px; color: var(--fg-3); line-height: 1.45;
  }
  .server-pill {
    margin-top: 16px; padding: 10px 12px;
    border-radius: 10px; border: 1px solid var(--line); background: var(--subtle);
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    font-size: 12.5px;
  }
  .server-url {
    font-family: "Space Mono", ui-monospace, "SF Mono", Menlo, monospace;
    color: var(--fg-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    user-select: text;
  }
  .dot {
    width: 8px; height: 8px; border-radius: 999px; background: var(--danger); flex-shrink: 0;
  }
  .actions {
    margin-top: 18px; display: flex; gap: 8px; flex-wrap: wrap;
  }
  button {
    appearance: none; border: 1px solid transparent; border-radius: 10px;
    height: 36px; padding: 0 14px; font-size: 13px; font-weight: 500;
    cursor: pointer; transition: background 0.14s, border-color 0.14s, opacity 0.14s;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  }
  button:disabled { opacity: 0.55; cursor: default; }
  .btn-primary {
    background: var(--accent); color: #fff; flex: 1;
  }
  .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
  .btn-secondary {
    background: var(--subtle); color: var(--fg); border-color: var(--line-strong);
  }
  .btn-secondary:hover:not(:disabled) { border-color: var(--fg-3); }
  .divider {
    margin: 22px 0 18px; height: 1px; background: var(--line);
  }
  label {
    display: block; font-size: 12px; font-weight: 500; color: var(--fg-2); margin-bottom: 6px;
  }
  .form-row {
    display: flex; gap: 8px;
  }
  input {
    flex: 1; min-width: 0; height: 36px; padding: 0 11px;
    border-radius: 10px; border: 1px solid var(--line-strong);
    background: var(--subtle); color: var(--fg);
    font-size: 13px; font-family: "Space Mono", ui-monospace, "SF Mono", Menlo, monospace;
    outline: none;
  }
  input:focus { border-color: var(--accent); }
  .error {
    margin-top: 12px; padding: 9px 11px; border-radius: 10px;
    background: var(--danger-soft); color: var(--danger);
    font-size: 12.5px; line-height: 1.4; display: none;
  }
  .error.show { display: block; }
</style>
</head>
<body>
<div class="dragbar"></div>
<main class="wrap">
  <section class="card">
    <div class="badge-row">
      <div class="icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/>
        </svg>
      </div>
      <div>
        <h1>Server disconnected</h1>
        <p class="sub" id="reason-text">{{.Reason}}</p>
      </div>
    </div>

    <div class="server-pill">
      <span class="server-url" id="server-url">{{.ServerURL}}</span>
      <span class="dot" title="Offline"></span>
    </div>

    <div class="actions">
      <button type="button" class="btn-primary" id="retry-btn">Retry connection</button>
      {{if not .IsLocal}}
      <button type="button" class="btn-secondary" id="local-btn">Switch to Local</button>
      {{end}}
    </div>

    <div class="divider"></div>

    <form id="switch-form">
      <label for="url-input">Or switch to another Sumi server</label>
      <div class="form-row">
        <input id="url-input" type="url" value="{{.ServerURL}}" placeholder="http://100.x.y.z:8087" required />
        <button type="submit" class="btn-secondary" id="switch-btn">Connect</button>
      </div>
    </form>

    <div class="error" id="err-box" role="alert"></div>
  </section>
</main>
<script>
  const TOKEN = {{.TokenJSON}};
  const DEFAULT_LOCAL_URL = {{.DefaultLocalJSON}};
  const errBox = document.getElementById("err-box");
  const retryBtn = document.getElementById("retry-btn");
  const localBtn = document.getElementById("local-btn");
  const switchForm = document.getElementById("switch-form");
  const switchBtn = document.getElementById("switch-btn");
  const urlInput = document.getElementById("url-input");

  function setError(msg) {
    if (!msg) {
      errBox.textContent = "";
      errBox.classList.remove("show");
      return;
    }
    errBox.textContent = msg;
    errBox.classList.add("show");
  }

  function setBusy(busy) {
    retryBtn.disabled = busy;
    if (localBtn) localBtn.disabled = busy;
    switchBtn.disabled = busy;
  }

  async function postControl(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + TOKEN,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || "Unable to reach server");
    }
    return data;
  }

  retryBtn.addEventListener("click", async () => {
    setError("");
    setBusy(true);
    retryBtn.textContent = "Reconnecting…";
    try {
      await postControl("/desktop/reconnect");
    } catch (e) {
      setError(e.message || "Still unable to reach the server.");
      retryBtn.textContent = "Retry connection";
      setBusy(false);
    }
  });

  if (localBtn) {
    localBtn.addEventListener("click", async () => {
      setError("");
      setBusy(true);
      try {
        await postControl("/desktop/server", { server_url: DEFAULT_LOCAL_URL });
      } catch (e) {
        setError(e.message || "Unable to switch to local server.");
        setBusy(false);
      }
    });
  }

  switchForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const raw = urlInput.value.trim();
    if (!raw) return;
    setError("");
    setBusy(true);
    try {
      await postControl("/desktop/server", { server_url: raw });
    } catch (e) {
      setError(e.message || "Unable to connect to that server.");
      setBusy(false);
    }
  });
</script>
</body>
</html>
`))

func (c *controlServer) handleOfflinePage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	token := r.URL.Query().Get("token")
	if subtle.ConstantTimeCompare([]byte(token), []byte(c.token)) != 1 {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	reason := strings.TrimSpace(r.URL.Query().Get("reason"))
	if reason == "" {
		reason = "Check that the server or tunnel is running, then retry or switch servers."
	}
	state := c.currentState()
	tokJSON, _ := json.Marshal(c.token)
	localJSON, _ := json.Marshal(state.DefaultLocalURL)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = offlinePageTmpl.Execute(w, map[string]any{
		"Reason":           reason,
		"ServerURL":        state.ServerURL,
		"IsLocal":          state.IsLocal,
		"TokenJSON":        template.JS(tokJSON),
		"DefaultLocalJSON": template.JS(localJSON),
		"SpaceGroteskB64":  offlineSpaceGroteskB64,
		"SpaceMonoB64":     offlineSpaceMonoB64,
	})
}
