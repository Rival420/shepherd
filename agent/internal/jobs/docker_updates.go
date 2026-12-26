// docker.checkupdates + docker.update — image update detection against public
// registries and watchtower-style guarded recreate (Milestone 6.1, D-016).
package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"shepherd/agent/internal/generated"
)

// registryHTTP talks to public registries over the normal network (the unix
// -socket client is docker-only). Anonymous pulls only — no credentials (D-016).
var registryHTTP = &http.Client{Timeout: 10 * time.Second}

const manifestAccept = "application/vnd.docker.distribution.manifest.list.v2+json, " +
	"application/vnd.oci.image.index.v1+json, " +
	"application/vnd.docker.distribution.manifest.v2+json, " +
	"application/vnd.oci.image.manifest.v1+json"

// ---- docker.checkupdates ----------------------------------------------------

func (r *Registry) dockerCheckUpdates(ctx context.Context, _ json.RawMessage) (any, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	var list []dockerListEntry
	if err := dockerGet(ctx, "/containers/json?all=1", &list); err != nil {
		return nil, err
	}

	result := generated.DockerCheckupdatesResult{Containers: []generated.ImageUpdate{}}

	// Dedupe by image ref: many containers share an image; one registry
	// round-trip per unique ref.
	type refState struct {
		local  string
		remote string
		err    bool
	}
	refCache := map[string]*refState{}

	for _, c := range list {
		name := containerName(c)
		ref := c.Image
		if name == "" || ref == "" || strings.Contains(ref, "@sha256:") || strings.HasPrefix(ref, "sha256:") {
			result.Skipped++
			continue
		}
		state, cached := refCache[ref]
		if !cached {
			state = &refState{}
			refCache[ref] = state
			local, err := localImageDigest(ctx, ref)
			if err != nil || local == "" {
				state.err = true // locally built / no registry digest
			} else {
				state.local = local
				remote, err := remoteImageDigest(ctx, ref)
				if err != nil {
					state.err = true
				} else {
					state.remote = remote
				}
			}
		}
		if state.err {
			result.Skipped++
			continue
		}
		result.Containers = append(result.Containers, generated.ImageUpdate{
			Name:            name,
			ImageRef:        ref,
			LocalDigest:     state.local,
			RemoteDigest:    state.remote,
			UpdateAvailable: state.local != state.remote,
		})
	}
	return result, nil
}

func containerName(c dockerListEntry) string {
	if len(c.Names) == 0 {
		return ""
	}
	return strings.TrimPrefix(c.Names[0], "/")
}

// localImageDigest returns the sha256 digest the image was pulled as.
func localImageDigest(ctx context.Context, ref string) (string, error) {
	var img struct {
		RepoDigests []string `json:"RepoDigests"`
	}
	if err := dockerGet(ctx, "/images/"+ref+"/json", &img); err != nil {
		return "", err
	}
	repo, _, _ := parseImageRef(ref)
	for _, rd := range img.RepoDigests {
		if at := strings.Index(rd, "@"); at > 0 {
			rdRepo, _, _ := parseImageRef(rd[:at])
			if rdRepo == repo {
				return rd[at+1:], nil
			}
		}
	}
	if len(img.RepoDigests) > 0 { // fall back to any digest (retagged pulls)
		if at := strings.Index(img.RepoDigests[0], "@"); at > 0 {
			return img.RepoDigests[0][at+1:], nil
		}
	}
	return "", nil // locally built
}

// parseImageRef splits "nginx:alpine" / "ghcr.io/owner/app:v1" into
// (host+repo canonical, registry host, tag).
func parseImageRef(ref string) (repo string, host string, tag string) {
	tag = "latest"
	rest := ref
	// split possible tag (careful: host may contain a port)
	if i := strings.LastIndex(rest, ":"); i > strings.LastIndex(rest, "/") {
		tag = rest[i+1:]
		rest = rest[:i]
	}
	host = "registry-1.docker.io"
	path := rest
	if i := strings.Index(rest, "/"); i > 0 && (strings.ContainsAny(rest[:i], ".:") || rest[:i] == "localhost") {
		host = rest[:i]
		path = rest[i+1:]
	}
	if host == "docker.io" {
		host = "registry-1.docker.io"
	}
	if host == "registry-1.docker.io" && !strings.Contains(path, "/") {
		path = "library/" + path
	}
	return path, host, tag
}

// remoteImageDigest resolves the current manifest digest via the v2 API with
// the generic anonymous Bearer-token flow (Docker Hub, ghcr, quay, …).
func remoteImageDigest(ctx context.Context, ref string) (string, error) {
	repo, host, tag := parseImageRef(ref)
	url := "https://" + host + "/v2/" + repo + "/manifests/" + tag

	digest, status, challenge, err := headManifest(ctx, url, "")
	if err != nil {
		return "", err
	}
	if status == http.StatusUnauthorized && challenge != "" {
		token, err := fetchRegistryToken(ctx, challenge, repo)
		if err != nil {
			return "", err
		}
		digest, status, _, err = headManifest(ctx, url, token)
		if err != nil {
			return "", err
		}
	}
	if status != http.StatusOK || digest == "" {
		return "", fmt.Errorf("registry %s: manifest HEAD status %d", host, status)
	}
	return digest, nil
}

func headManifest(ctx context.Context, url, token string) (digest string, status int, challenge string, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, url, nil)
	if err != nil {
		return "", 0, "", err
	}
	req.Header.Set("Accept", manifestAccept)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := registryHTTP.Do(req)
	if err != nil {
		return "", 0, "", err
	}
	defer res.Body.Close()
	io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	return res.Header.Get("Docker-Content-Digest"), res.StatusCode, res.Header.Get("Www-Authenticate"), nil
}

// fetchRegistryToken follows a `Bearer realm="...",service="...",scope=...`
// challenge anonymously.
func fetchRegistryToken(ctx context.Context, challenge, repo string) (string, error) {
	params := map[string]string{}
	challenge = strings.TrimPrefix(strings.TrimSpace(challenge), "Bearer ")
	for _, part := range strings.Split(challenge, ",") {
		if k, v, ok := strings.Cut(strings.TrimSpace(part), "="); ok {
			params[k] = strings.Trim(v, `"`)
		}
	}
	realm := params["realm"]
	if realm == "" || !strings.HasPrefix(realm, "https://") {
		return "", fmt.Errorf("registry auth: unsupported challenge")
	}
	url := realm + "?service=" + params["service"] + "&scope=repository:" + repo + ":pull"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	res, err := registryHTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("registry auth: token status %d", res.StatusCode)
	}
	var body struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 64*1024)).Decode(&body); err != nil {
		return "", err
	}
	if body.Token != "" {
		return body.Token, nil
	}
	return body.AccessToken, nil
}

// ---- docker.update ----------------------------------------------------------

func dockerDo(ctx context.Context, method, path string, body any) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		buf, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		reader = bytes.NewReader(buf)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://docker"+path, reader)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := dockerHTTP.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(res.Body, 1024*1024))
	return res.StatusCode, out, nil
}

func expect(status int, want int, what string, detail []byte) error {
	if status == want {
		return nil
	}
	return fmt.Errorf("%s: status %d: %s", what, status, tail(detail, 300))
}

func (r *Registry) dockerUpdate(ctx context.Context, params json.RawMessage) (any, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	var p generated.DockerUpdateParams
	if err := json.Unmarshal(params, &p); err != nil || !validContainerName(p.Name) {
		return nil, fmt.Errorf("docker.update: valid params.name required")
	}

	// Full config of the running container — this is what we recreate from.
	var full struct {
		ID     string          `json:"Id"`
		Config json.RawMessage `json:"Config"`
		// Image ref as created (Config.Image) is inside Config; HostConfig verbatim
		HostConfig      json.RawMessage `json:"HostConfig"`
		NetworkSettings struct {
			Networks map[string]json.RawMessage `json:"Networks"`
		} `json:"NetworkSettings"`
	}
	if err := dockerGet(ctx, "/containers/"+p.Name+"/json", &full); err != nil {
		return nil, err
	}
	var cfg map[string]json.RawMessage
	if err := json.Unmarshal(full.Config, &cfg); err != nil {
		return nil, err
	}
	var imageRef string
	if err := json.Unmarshal(cfg["Image"], &imageRef); err != nil || imageRef == "" || strings.Contains(imageRef, "@sha256:") {
		return nil, fmt.Errorf("docker.update: container %s has no updatable tag reference", p.Name)
	}

	oldDigest, _ := localImageDigest(ctx, imageRef)

	// 1. pull the newest image for the same ref
	repoRef, _, tag := parseImageRef(imageRef)
	_ = repoRef
	pullPath := "/images/create?fromImage=" + strings.TrimSuffix(imageRef, ":"+tag) + "&tag=" + tag
	status, out, err := dockerDo(ctx, http.MethodPost, pullPath, nil)
	if err != nil {
		return nil, fmt.Errorf("pull: %w", err)
	}
	if err := expect(status, http.StatusOK, "pull "+imageRef, out); err != nil {
		return nil, err
	}
	newDigest, _ := localImageDigest(ctx, imageRef)
	if newDigest != "" && newDigest == oldDigest {
		return generated.DockerUpdateResult{Name: p.Name, ImageRef: imageRef, OldDigest: oldDigest, NewDigest: newDigest, Updated: false}, nil
	}

	// 2. stop + rename the original out of the way (it is our rollback)
	oldName := p.Name + "-shepherd-old"
	if status, out, err = dockerDo(ctx, http.MethodPost, "/containers/"+p.Name+"/stop?t=30", nil); err != nil {
		return nil, err
	} else if status != http.StatusNoContent && status != http.StatusNotModified {
		return nil, expect(status, http.StatusNoContent, "stop "+p.Name, out)
	}
	if status, out, err = dockerDo(ctx, http.MethodPost, "/containers/"+p.Name+"/rename?name="+oldName, nil); err != nil {
		return nil, err
	} else if err := expect(status, http.StatusNoContent, "rename "+p.Name, out); err != nil {
		return nil, err
	}

	rollback := func() {
		dockerDo(context.WithoutCancel(ctx), http.MethodPost, "/containers/"+oldName+"/rename?name="+p.Name, nil)
		dockerDo(context.WithoutCancel(ctx), http.MethodPost, "/containers/"+p.Name+"/start", nil)
	}

	// 3. create + start the replacement with identical config
	createBody := map[string]any{}
	for k, v := range cfg {
		createBody[k] = v
	}
	createBody["HostConfig"] = full.HostConfig
	if len(full.NetworkSettings.Networks) > 0 {
		createBody["NetworkingConfig"] = map[string]any{"EndpointsConfig": full.NetworkSettings.Networks}
	}
	status, out, err = dockerDo(ctx, http.MethodPost, "/containers/create?name="+p.Name, createBody)
	if err != nil || status != http.StatusCreated {
		rollback()
		if err != nil {
			return nil, fmt.Errorf("create: %w", err)
		}
		return nil, expect(status, http.StatusCreated, "create "+p.Name, out)
	}
	status, out, err = dockerDo(ctx, http.MethodPost, "/containers/"+p.Name+"/start", nil)
	if err != nil || status != http.StatusNoContent {
		dockerDo(context.WithoutCancel(ctx), http.MethodDelete, "/containers/"+p.Name+"?force=1", nil)
		rollback()
		if err != nil {
			return nil, fmt.Errorf("start: %w", err)
		}
		return nil, expect(status, http.StatusNoContent, "start "+p.Name, out)
	}

	// 4. verify it stays up briefly, then drop the old container
	select {
	case <-time.After(3 * time.Second):
	case <-ctx.Done():
	}
	var check struct {
		State struct {
			Running bool `json:"Running"`
		} `json:"State"`
	}
	if err := dockerGet(ctx, "/containers/"+p.Name+"/json", &check); err != nil || !check.State.Running {
		dockerDo(context.WithoutCancel(ctx), http.MethodDelete, "/containers/"+p.Name+"?force=1", nil)
		rollback()
		return nil, fmt.Errorf("docker.update: new container did not stay running — rolled back")
	}
	dockerDo(context.WithoutCancel(ctx), http.MethodDelete, "/containers/"+oldName+"?v=0", nil)

	return generated.DockerUpdateResult{Name: p.Name, ImageRef: imageRef, OldDigest: oldDigest, NewDigest: newDigest, Updated: true}, nil
}
