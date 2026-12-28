package computer

import (
	"context"

	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/schedulecheck"
)

func (d *Daemon) handleScheduleCheck(ctx context.Context, req protocol.ScheduleCheckFrame) {
	d.mu.RLock()
	ag := d.agents[req.AgentMemberID]
	d.mu.RUnlock()
	status := protocol.CheckFailed
	if ag != nil && !d.isDraining() {
		if _, busy := ag.checks.LoadOrStore(req.ScheduleID, struct{}{}); !busy {
			defer ag.checks.Delete(req.ScheduleID)
			status = schedulecheck.Run(ctx, ag.homeDir, ag.workDir, req.ScheduleID)
		}
	}
	d.sendWS(protocol.Envelope{Type: protocol.TypeScheduleCheckResult, ScheduleCheckResult: &protocol.ScheduleCheckResultFrame{RequestID: req.RequestID, Status: status}})
}
