// updates.check + updates.apply handlers — apt (Debian/Ubuntu) and dnf
// (Fedora/RHEL family). Spec: docs-shepherd/02-Features/Update-Management.md
//
// Privilege model: the agent runs unprivileged; privileged package-manager
// calls go through `sudo -n` and rely on the narrow sudoers rule the installer
// writes with --enable-updates. Without it, updates.check degrades (no
// metadata refresh) and updates.apply fails with a clear error.
package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"shepherd/agent/internal/generated"
)

var applyLockPath = "/var/lib/shepherd/updates-apply.lock"

const applyLockMaxAge = 30 * time.Minute

var pkgNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9+._:-]*$`)

// runCmd executes a command, optionally elevated via `sudo -n` when the agent
// is not root. Returns combined output regardless of error.
func runCmd(ctx context.Context, elevate bool, name string, args ...string) ([]byte, error) {
	if elevate && os.Geteuid() != 0 {
		args = append([]string{"-n", name}, args...)
		name = "sudo"
	}
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), "DEBIAN_FRONTEND=noninteractive", "LC_ALL=C")
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	return buf.Bytes(), err
}

// ---- updates.check ----------------------------------------------------------

func (r *Registry) updatesCheck(ctx context.Context, _ json.RawMessage) (any, error) {
	switch detectPkgManager() {
	case "apt":
		return checkApt(ctx)
	case "dnf":
		return checkDnf(ctx)
	default:
		return nil, fmt.Errorf("%w: no supported package manager (apt/dnf)", ErrUnsupported)
	}
}

var aptListRe = regexp.MustCompile(`^([^/]+)/(\S+)\s+(\S+)\s+\S+\s+\[upgradable from: ([^\]]+)\]`)

func checkApt(ctx context.Context) (generated.UpdatesCheckResult, error) {
	result := generated.UpdatesCheckResult{PackageManager: "apt", Updates: []generated.PendingUpdate{}}

	// Metadata refresh needs root; degrade to possibly-stale lists without it.
	if _, err := runCmd(ctx, true, "apt-get", "update", "-qq"); err != nil {
		fmt.Fprintf(os.Stderr, "updates.check: apt-get update failed (no sudoers rule? --enable-updates): %v\n", err)
	}

	out, err := runCmd(ctx, false, "apt", "list", "--upgradable")
	if err != nil {
		return result, fmt.Errorf("apt list --upgradable: %w", err)
	}
	for _, line := range strings.Split(string(out), "\n") {
		m := aptListRe.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		u := generated.PendingUpdate{
			Name:      m[1],
			Candidate: m[3],
			Current:   m[4],
			Security:  strings.Contains(m[2], "-security"),
		}
		result.Updates = append(result.Updates, u)
		result.TotalCount++
		if u.Security {
			result.SecurityCount++
		}
	}
	if _, err := os.Stat("/var/run/reboot-required"); err == nil {
		result.RebootRequired = true
	}
	return result, nil
}

var dnfLineRe = regexp.MustCompile(`^(\S+)\.\S+\s+(\S+)\s+\S+`)

func checkDnf(ctx context.Context) (generated.UpdatesCheckResult, error) {
	result := generated.UpdatesCheckResult{PackageManager: "dnf", Updates: []generated.PendingUpdate{}}

	parse := func(out []byte) map[string]string {
		pkgs := map[string]string{}
		for _, line := range strings.Split(string(out), "\n") {
			if m := dnfLineRe.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
				pkgs[m[1]] = m[2]
			}
		}
		return pkgs
	}

	// exit code 100 = updates available; 0 = none — both are success for us
	all, err := runCmd(ctx, false, "dnf", "-q", "check-update")
	if err != nil && exitCode(err) != 100 {
		return result, fmt.Errorf("dnf check-update: %w", err)
	}
	sec, _ := runCmd(ctx, false, "dnf", "-q", "check-update", "--security")

	secSet := parse(sec)
	for name, candidate := range parse(all) {
		u := generated.PendingUpdate{Name: name, Candidate: candidate, Security: secSet[name] != ""}
		result.Updates = append(result.Updates, u)
		result.TotalCount++
		if u.Security {
			result.SecurityCount++
		}
	}
	if _, err := runCmd(ctx, false, "dnf", "needs-restarting", "-r"); err != nil && exitCode(err) == 1 {
		result.RebootRequired = true
	}
	return result, nil
}

func exitCode(err error) int {
	var ee *exec.ExitError
	if ok := asExitError(err, &ee); ok {
		return ee.ExitCode()
	}
	return -1
}

func asExitError(err error, target **exec.ExitError) bool {
	for e := err; e != nil; {
		if ee, ok := e.(*exec.ExitError); ok {
			*target = ee
			return true
		}
		u, ok := e.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		e = u.Unwrap()
	}
	return false
}

// ---- updates.apply ----------------------------------------------------------

func (r *Registry) updatesApply(ctx context.Context, params json.RawMessage) (any, error) {
	pkgMgr := detectPkgManager()
	if pkgMgr == "none" {
		return nil, fmt.Errorf("%w: no supported package manager", ErrUnsupported)
	}
	var p generated.UpdatesApplyParams
	if err := json.Unmarshal(params, &p); err != nil || (p.Mode != "all" && p.Mode != "security") {
		return nil, fmt.Errorf("updates.apply: params.mode must be 'all' or 'security'")
	}

	// Lock file guards against re-runs under at-least-once delivery.
	if err := acquireApplyLock(); err != nil {
		return nil, err
	}
	defer os.Remove(applyLockPath)

	result := generated.UpdatesApplyResult{PackageManager: pkgMgr, Mode: p.Mode}
	var out []byte
	var err error

	switch pkgMgr {
	case "apt":
		out, err = applyApt(ctx, p.Mode, &result)
	case "dnf":
		args := []string{"-y", "upgrade"}
		if p.Mode == "security" {
			args = append(args, "--security")
		}
		out, err = runCmd(ctx, true, "dnf", args...)
	}
	result.OutputTail = tail(out, 8192)
	if err != nil {
		return nil, fmt.Errorf("apply failed: %v; output tail: %s", err, tail(out, 1024))
	}

	if m := regexp.MustCompile(`(\d+) upgraded`).FindSubmatch(out); m != nil {
		result.UpgradedCount, _ = strconv.ParseInt(string(m[1]), 10, 64)
	}
	if _, statErr := os.Stat("/var/run/reboot-required"); statErr == nil {
		result.RebootRequired = true
	}
	return result, nil
}

func applyApt(ctx context.Context, mode string, result *generated.UpdatesApplyResult) ([]byte, error) {
	// return the refresh output on failure — 'exit status 1' alone is
	// undiagnosable (sudo denial vs repo error look identical without it)
	if out, err := runCmd(ctx, true, "apt-get", "update", "-qq"); err != nil {
		return out, fmt.Errorf("apt-get update: %w (missing sudoers rule? rerun install.sh with --enable-updates)", err)
	}
	confArgs := []string{"-y", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"}

	if mode == "all" {
		return runCmd(ctx, true, "apt-get", append(confArgs, "upgrade")...)
	}

	// security-only: upgrade exactly the packages the -security pockets offer
	check, err := checkApt(ctx)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, u := range check.Updates {
		if u.Security && pkgNameRe.MatchString(u.Name) {
			names = append(names, u.Name)
		}
	}
	if len(names) == 0 {
		result.UpgradedCount = 0
		return []byte("no security updates pending"), nil
	}
	args := append(confArgs, "install", "--only-upgrade")
	out, err := runCmd(ctx, true, "apt-get", append(args, names...)...)
	if err == nil {
		result.UpgradedCount = int64(len(names))
	}
	return out, err
}

func acquireApplyLock() error {
	if err := os.MkdirAll(filepath.Dir(applyLockPath), 0o700); err != nil {
		return err
	}
	if info, err := os.Stat(applyLockPath); err == nil {
		if time.Since(info.ModTime()) < applyLockMaxAge {
			return fmt.Errorf("updates.apply already in progress (lock %s)", applyLockPath)
		}
		os.Remove(applyLockPath) // stale lock from a crashed run
	}
	f, err := os.OpenFile(applyLockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("acquire apply lock: %w", err)
	}
	return f.Close()
}

func tail(b []byte, n int) string {
	if len(b) <= n {
		return string(b)
	}
	return string(b[len(b)-n:])
}
