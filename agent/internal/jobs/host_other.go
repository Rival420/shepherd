//go:build !linux

// Non-Linux hosts are development machines only; production agents run on Linux VPSes.
package jobs

import (
	"os/exec"
	"strings"
)

func kernelVersion() string {
	out, err := exec.Command("uname", "-r").Output()
	if err != nil {
		return "unknown"
	}
	return strings.TrimSpace(string(out))
}

func uptimeSeconds() int64 {
	return 0
}
