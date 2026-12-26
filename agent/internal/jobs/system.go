// system.reboot — delayed reboot so the ok-result outruns the shutdown
// (Milestone 6.3, D-018). Requires the --enable-reboot sudoers grant.
package jobs

import (
	"context"
	"encoding/json"
	"fmt"

	"shepherd/agent/internal/generated"
)

func (r *Registry) systemReboot(ctx context.Context, _ json.RawMessage) (any, error) {
	out, err := runCmd(ctx, true, "shutdown", "-r", "+1", "Shepherd-initiated reboot")
	if err != nil {
		return nil, fmt.Errorf("system.reboot: %v — is the --enable-reboot sudoers rule installed? output: %s", err, tail(out, 300))
	}
	return generated.SystemRebootResult{ScheduledInS: 60}, nil
}
