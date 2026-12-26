// Package spool persists unreported job results across restarts and network
// outages — docs-shepherd/01-Architecture/Agent.md. JSONL file, bounded;
// oldest entries drop first when full.
package spool

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"shepherd/agent/internal/generated"
)

const maxEntries = 1000

type Spool struct {
	path string
}

func New(dir string) (*Spool, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create spool dir: %w", err)
	}
	return &Spool{path: filepath.Join(dir, "results.jsonl")}, nil
}

// Append adds results to the spool, dropping oldest entries beyond capacity.
func (s *Spool) Append(results ...generated.JobResult) error {
	existing, err := s.Load()
	if err != nil {
		existing = nil // corrupt spool: start over rather than wedge the agent
	}
	all := append(existing, results...)
	if len(all) > maxEntries {
		all = all[len(all)-maxEntries:]
	}
	return s.rewrite(all)
}

// Load returns all spooled results (oldest first).
func (s *Spool) Load() ([]generated.JobResult, error) {
	f, err := os.Open(s.path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var results []generated.JobResult
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		var r generated.JobResult
		if err := json.Unmarshal(scanner.Bytes(), &r); err != nil {
			continue // skip corrupt lines
		}
		results = append(results, r)
	}
	return results, scanner.Err()
}

// Clear removes the first n results (after they were delivered successfully).
func (s *Spool) Clear(n int) error {
	all, err := s.Load()
	if err != nil {
		return err
	}
	if n >= len(all) {
		return s.rewrite(nil)
	}
	return s.rewrite(all[n:])
}

func (s *Spool) rewrite(results []generated.JobResult) error {
	tmp := s.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(f)
	for _, r := range results {
		line, err := json.Marshal(r)
		if err != nil {
			continue
		}
		w.Write(line)
		w.WriteByte('\n')
	}
	if err := w.Flush(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}
