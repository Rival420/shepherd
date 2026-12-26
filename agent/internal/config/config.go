// Package config loads /etc/shepherd/agent.toml —
// documented in docs-shepherd/04-Operations/Agent-Installation.md.
package config

import (
	"fmt"
	"strings"

	"github.com/BurntSushi/toml"
)

type Config struct {
	ServerURL     string `toml:"server_url"`
	AgentID       string `toml:"agent_id"`
	AgentToken    string `toml:"agent_token"`
	PollIntervalS int    `toml:"poll_interval_s"`
	SpoolDir      string `toml:"spool_dir"`
}

func Load(path string, insecureDev bool) (*Config, error) {
	cfg := &Config{
		PollIntervalS: 30,
		SpoolDir:      "/var/lib/shepherd",
	}
	if _, err := toml.DecodeFile(path, cfg); err != nil {
		return nil, fmt.Errorf("read config %s: %w", path, err)
	}
	if cfg.ServerURL == "" || cfg.AgentID == "" || cfg.AgentToken == "" {
		return nil, fmt.Errorf("config %s: server_url, agent_id and agent_token are required", path)
	}
	cfg.ServerURL = strings.TrimRight(cfg.ServerURL, "/")
	if !strings.HasPrefix(cfg.ServerURL, "https://") && !insecureDev {
		return nil, fmt.Errorf("server_url must be https:// (use --insecure-dev for local development)")
	}
	return cfg, nil
}
