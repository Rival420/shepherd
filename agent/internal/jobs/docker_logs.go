// docker.logs — bounded container log tail (Milestone 6.4, D-019).
package jobs

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"

	"shepherd/agent/internal/generated"
)

const (
	logsDefaultTail = 200
	logsMaxTail     = 1000
	logsMaxBytes    = 64 * 1024
	logsReadCap     = 4 * 1024 * 1024 // hard bound on what we ever read
)

func (r *Registry) dockerLogs(ctx context.Context, params json.RawMessage) (any, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	var p generated.DockerLogsParams
	if err := json.Unmarshal(params, &p); err != nil || !validContainerName(p.Name) {
		return nil, fmt.Errorf("docker.logs: valid params.name required")
	}
	tail := int64(logsDefaultTail)
	if p.Tail > 0 && p.Tail <= logsMaxTail {
		tail = p.Tail
	}

	// TTY containers emit a raw stream; non-TTY ones are multiplexed with
	// 8-byte frame headers we must strip.
	var inspect struct {
		Config struct {
			Tty bool `json:"Tty"`
		} `json:"Config"`
	}
	if err := dockerGet(ctx, "/containers/"+p.Name+"/json", &inspect); err != nil {
		return nil, err
	}

	path := "/containers/" + p.Name + "/logs?stdout=1&stderr=1&timestamps=1&tail=" + strconv.FormatInt(tail, 10)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return nil, err
	}
	res, err := dockerHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("docker logs %s: %s", p.Name, res.Status)
	}

	raw, err := io.ReadAll(io.LimitReader(res.Body, logsReadCap))
	if err != nil {
		return nil, err
	}
	text := raw
	if !inspect.Config.Tty {
		text = demuxDockerStream(raw)
	}

	truncated := false
	if len(text) > logsMaxBytes {
		text = text[len(text)-logsMaxBytes:] // keep the tail
		truncated = true
	}
	return generated.DockerLogsResult{Name: p.Name, Lines: string(text), Truncated: truncated}, nil
}

// demuxDockerStream strips the 8-byte frame headers of docker's multiplexed
// stdout/stderr stream: [stream:1][000][size:4 BE][payload...].
func demuxDockerStream(raw []byte) []byte {
	out := make([]byte, 0, len(raw))
	for len(raw) >= 8 {
		size := binary.BigEndian.Uint32(raw[4:8])
		raw = raw[8:]
		if uint32(len(raw)) < size {
			out = append(out, raw...) // partial trailing frame
			break
		}
		out = append(out, raw[:size]...)
		raw = raw[size:]
	}
	return out
}
