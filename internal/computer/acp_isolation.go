package computer

import (
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver/ryndriver"
)

// acpRuntimeDir returns the isolated config directory under Agent Home for a known ACP provider.
func acpRuntimeDir(agentHome, provider string) string {
	return ryndriver.RuntimeDir(agentHome, provider)
}

// prepareACPRuntimeDir creates the provider's isolated runtime directory under Agent Home and
// syncs only auth/model config from the host via github.com/abcdlsj/ryn/isolation.
func prepareACPRuntimeDir(agentHome string, cfg domain.DriverConfig) error {
	return ryndriver.PrepareIsolation(agentHome, cfg)
}
