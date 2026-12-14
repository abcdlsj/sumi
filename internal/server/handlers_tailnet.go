package server

import (
	"net/http"
	"strings"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/tailnet"
)

func requestOrigin(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	if r.Host == "" {
		return ""
	}
	return scheme + "://" + r.Host
}

func (s *Server) handleDiscoverTailnetComputers(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	comps, err := s.svc.ListComputers(r.Context(), actor.SpaceID)
	if err != nil {
		writeError(w, err)
		return
	}
	existing := make(map[string]bool, len(comps)*2)
	for _, c := range comps {
		if c.OwnerMemberID != actor.ID {
			continue
		}
		if k := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(c.Hostname), ".local")); k != "" {
			existing[k] = true
		}
		if k := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(c.Name), ".local")); k != "" {
			existing[k] = true
		}
	}
	probe := r.URL.Query().Get("probe") == "1" || r.URL.Query().Get("probe") == "true"
	res := tailnet.Discover(r.Context(), probe, existing, requestOrigin(r))
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleConnectTailnetComputer(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	user, err := s.requireUser(r)
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		PeerID           string `json:"peer_id"`
		Name             string `json:"name"`
		ServerURL        string `json:"server_url"`
		InstallIfMissing bool   `json:"install_if_missing"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	peerID := strings.TrimSpace(body.PeerID)
	if peerID == "" {
		writeError(w, domain.NewError(domain.CodeInvalidArgument, "peer_id is required"))
		return
	}

	// Resolve peer from live tailscale status so arbitrary hosts cannot be targeted over SSH.
	disc := tailnet.Discover(r.Context(), false, nil, requestOrigin(r))
	if !disc.Available {
		writeError(w, domain.NewError(domain.CodeUnavailable, disc.Reason))
		return
	}
	var target *tailnet.Peer
	for i := range disc.Peers {
		if disc.Peers[i].ID == peerID {
			target = &disc.Peers[i]
			break
		}
	}
	if target == nil {
		writeError(w, domain.NewError(domain.CodeNotFound, "tailnet peer not found or offline"))
		return
	}

	serverURL := strings.TrimSpace(body.ServerURL)
	if serverURL == "" {
		serverURL = disc.SuggestedServerURL
	}
	if serverURL == "" {
		writeError(w, domain.NewError(domain.CodeInvalidArgument, "server_url is required"))
		return
	}

	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = target.Hostname
	}

	comp, token, err := s.svc.PairComputerDirect(r.Context(), user.ID, name, target.Hostname, target.OS)
	if err != nil {
		writeError(w, err)
		return
	}

	res, err := tailnet.Provision(r.Context(), *target, serverURL, token, body.InstallIfMissing)
	if err != nil {
		// Roll back the newly created Computer so failed SSH provisioning never leaves an orphan row.
		_ = s.svc.DeleteComputer(r.Context(), actor, comp.ID)
		writeError(w, domain.NewError(domain.CodeUnavailable, err.Error()))
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"computer":  comp,
		"installed": res.Installed,
		"started":   res.Started,
		"version":   res.Version,
	})
}
