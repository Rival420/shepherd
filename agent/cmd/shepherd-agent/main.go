// shepherd-agent — the flock side of Shepherd.
// Design: docs-shepherd/01-Architecture/Agent.md
package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"shepherd/agent/internal/config"
	"shepherd/agent/internal/jobs"
	"shepherd/agent/internal/loop"
	"shepherd/agent/internal/spool"
)

// Bump the minor with each milestone that changes the job catalog
// (docs-shepherd/05-Roadmap/) — the dashboard shows this per agent and it's
// the only way to see who's running which capabilities.
const version = "1.0.0"

func main() {
	configPath := flag.String("config", "/etc/shepherd/agent.toml", "path to agent config")
	insecureDev := flag.Bool("insecure-dev", false, "allow http:// server_url (local development only)")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Println(version)
		return
	}

	cfg, err := config.Load(*configPath, *insecureDev)
	if err != nil {
		slog.Error("startup failed", "error", err)
		os.Exit(1)
	}

	sp, err := spool.New(cfg.SpoolDir)
	if err != nil {
		slog.Error("startup failed", "error", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	loop.New(cfg, jobs.NewRegistry(version), sp, version).Run(ctx)
	slog.Info("agent stopped")
}
