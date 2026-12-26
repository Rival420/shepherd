// cve.check handler — which CVEs would the pending OS updates fix?
// Spec: docs-shepherd/02-Features/CVE-Warnings.md (D-022).
//
// apt: ask OSV.dev which CVEs affect the installed and the candidate version of
// each source package; the difference is what the update fixes. dnf: the
// distro's own advisories already carry CVE ids. Severity and known-exploited
// status are the server's job.
package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"shepherd/agent/internal/generated"
)

var (
	osvBatchURL = "https://api.osv.dev/v1/querybatch"
	osvClient   = &http.Client{Timeout: 60 * time.Second}

	cveIDRe     = regexp.MustCompile(`^(?:UBUNTU-|DEBIAN-)?(CVE-\d{4}-\d{4,})$`)
	dottedAbiRe = regexp.MustCompile(`^(\d+\.\d+\.\d+)\.(\d+)\.\d+`)
	// names reach rpm's command line, so they must never look like an option
	nevraRe = regexp.MustCompile(`^([A-Za-z0-9_][A-Za-z0-9._+-]*)-([^-]+-[^-]+)\.(?:x86_64|aarch64|noarch|i686)$`)
	srpmRe  = regexp.MustCompile(`^(.+)-[^-]+-[^-]+\.src\.rpm$`)
)

const (
	osvMaxRounds   = 60  // pages per query; the kernel needs about 13
	osvMaxPerBatch = 500 // OSV allows 1000 queries per request
)

func (r *Registry) cveCheck(ctx context.Context, _ json.RawMessage) (any, error) {
	result := generated.CveCheckResult{Packages: []generated.CvePackage{}}
	var pkgs []generated.CvePackage
	var err error
	switch result.PackageManager = detectPkgManager(); result.PackageManager {
	case "apt":
		pkgs, err = cvesApt(ctx)
	case "dnf":
		pkgs, err = cvesDnf(ctx)
	default:
		return nil, fmt.Errorf("%w: no supported package manager (apt/dnf)", ErrUnsupported)
	}
	if err != nil {
		return nil, err
	}
	for _, p := range pkgs {
		if len(p.Cves) > 0 {
			result.Packages = append(result.Packages, p)
		}
	}
	// Kernels carry thousands of CVEs; last, so the server scores the rest first.
	sort.Slice(result.Packages, func(i, j int) bool {
		a, b := result.Packages[i].Name, result.Packages[j].Name
		if ka, kb := isKernel(a), isKernel(b); ka != kb {
			return kb
		}
		return a < b
	})
	return result, nil
}

func isKernel(name string) bool {
	return name == "linux" || strings.HasPrefix(name, "linux-") || name == "kernel"
}

// ---- apt ----------------------------------------------------------------------

func osvEcosystem(osRelease string) (string, error) {
	v := map[string]string{}
	for _, line := range strings.Split(osRelease, "\n") {
		if key, val, ok := strings.Cut(line, "="); ok {
			v[key] = strings.Trim(strings.TrimSpace(val), `"'`)
		}
	}
	switch {
	case v["VERSION_ID"] == "":
	case v["ID"] == "ubuntu":
		return "Ubuntu:" + v["VERSION_ID"], nil
	case v["ID"] == "debian":
		return "Debian:" + v["VERSION_ID"], nil
	}
	return "", fmt.Errorf("%w: no CVE data for distro %q %q", ErrUnsupported, v["ID"], v["VERSION_ID"])
}

type srcPkg struct{ name, version string }

// normalizeSource maps a binary package to the source name/version OSV knows.
// ok=false means the package says nothing about what is actually running.
func normalizeSource(binary, binVersion, source, srcVersion string) (srcPkg, bool) {
	if !strings.HasPrefix(source, "linux") || source == "linux-firmware" || source == "linux-base" {
		return srcPkg{source, srcVersion}, true
	}
	// Kernel headers and tools share the kernel's source package; only the
	// image package is the running kernel.
	if !strings.HasPrefix(binary, "linux-image") {
		return srcPkg{}, false
	}
	if strings.HasPrefix(source, "linux-signed-") { // Debian: 6.1.76+1 -> 6.1.76-1
		return srcPkg{"linux", binVersion}, true
	}
	// Ubuntu: linux-meta[-flavour] tracks linux[-flavour]. Some releases write
	// the meta version as 5.15.0.112.112, meaning ABI 5.15.0-112.
	name := strings.Replace(strings.Replace(source, "linux-meta", "linux", 1), "linux-signed", "linux", 1)
	version := srcVersion
	if m := dottedAbiRe.FindStringSubmatch(version); m != nil {
		version = m[1] + "-" + m[2] + ".9999"
	}
	return srcPkg{name, version}, true
}

// parseAptShow reads `apt-cache show` stanzas into binary -> source.
func parseAptShow(out string) map[string]srcPkg {
	res := map[string]srcPkg{}
	for _, stanza := range strings.Split(out, "\n\n") {
		var bin, ver, src, srcVer string
		for _, line := range strings.Split(stanza, "\n") {
			switch key, val, _ := strings.Cut(line, ": "); key {
			case "Package":
				bin = val
			case "Version":
				ver = val
			case "Source":
				src = val
				if n, v, ok := strings.Cut(val, " ("); ok {
					src, srcVer = n, strings.TrimSuffix(v, ")")
				}
			}
		}
		if bin == "" || ver == "" {
			continue
		}
		if src == "" {
			src = bin
		}
		if srcVer == "" {
			srcVer = ver
		}
		if s, ok := normalizeSource(bin, ver, src, srcVer); ok {
			res[bin] = s
		}
	}
	return res
}

func cvesApt(ctx context.Context) ([]generated.CvePackage, error) {
	osRelease, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return nil, err
	}
	eco, err := osvEcosystem(string(osRelease))
	if err != nil {
		return nil, err
	}
	check, err := checkApt(ctx)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, u := range check.Updates {
		if pkgNameRe.MatchString(u.Name) {
			names = append(names, u.Name)
		}
	}
	if len(names) == 0 {
		return nil, nil
	}

	const format = "${Package}\t${Version}\t${source:Package}\t${source:Version}\n"
	out, err := runCmd(ctx, false, "dpkg-query", "-W", "-f", format)
	if err != nil {
		return nil, fmt.Errorf("dpkg-query: %w", err)
	}
	installed := map[string]srcPkg{}
	for _, line := range strings.Split(string(out), "\n") {
		if f := strings.Split(line, "\t"); len(f) == 4 {
			if s, ok := normalizeSource(f[0], f[1], f[2], f[3]); ok {
				installed[f[0]] = s
			}
		}
	}
	out, err = runCmd(ctx, false, "apt-cache", append([]string{"show", "--no-all-versions"}, names...)...)
	if err != nil {
		return nil, fmt.Errorf("apt-cache show: %w", err)
	}
	candidates := parseAptShow(string(out))

	// One entry per source package, however many binaries it builds.
	seen := map[string]bool{}
	var pkgs []generated.CvePackage
	var queries []srcPkg
	for _, n := range names {
		cur, okCur := installed[n]
		cand, okCand := candidates[n]
		if !okCur || !okCand || cur.name != cand.name || cur.version == cand.version || seen[cur.name] {
			continue
		}
		seen[cur.name] = true
		pkgs = append(pkgs, generated.CvePackage{Name: cur.name, Current: cur.version, FixedVersion: cand.version})
		queries = append(queries, cur, cand)
	}
	affected, err := osvAffected(ctx, eco, queries)
	if err != nil {
		return nil, err
	}
	for i := range pkgs {
		pkgs[i].Cves = fixedCves(affected[2*i], affected[2*i+1])
	}
	return pkgs, nil
}

// fixedCves returns the CVEs in before but not in after, sorted.
func fixedCves(before, after map[string]bool) []string {
	fixed := []string{}
	for id := range before {
		if !after[id] {
			fixed = append(fixed, id)
		}
	}
	sort.Strings(fixed)
	return fixed
}

type osvQuery struct {
	Package struct {
		Name      string `json:"name"`
		Ecosystem string `json:"ecosystem"`
	} `json:"package"`
	Version   string `json:"version"`
	PageToken string `json:"page_token,omitempty"`
}

// osvAffected returns, per query, the CVE ids affecting that package version.
// All or nothing: a half-read candidate list would report unfixed CVEs as fixed.
func osvAffected(ctx context.Context, ecosystem string, pkgs []srcPkg) ([]map[string]bool, error) {
	found := make([]map[string]bool, len(pkgs))
	tokens := make([]string, len(pkgs))
	todo := make([]int, len(pkgs))
	for i := range pkgs {
		found[i] = map[string]bool{}
		todo[i] = i
	}
	for round := 0; len(todo) > 0; round++ {
		if round >= osvMaxRounds {
			return nil, fmt.Errorf("osv: more than %d pages of results", osvMaxRounds)
		}
		var next []int
		for start := 0; start < len(todo); start += osvMaxPerBatch {
			batch := todo[start:min(start+osvMaxPerBatch, len(todo))]
			queries := make([]osvQuery, len(batch))
			for i, idx := range batch {
				queries[i].Package.Name = pkgs[idx].name
				queries[i].Package.Ecosystem = ecosystem
				queries[i].Version = pkgs[idx].version
				queries[i].PageToken = tokens[idx]
			}
			results, err := osvPost(ctx, queries)
			if err != nil {
				return nil, err
			}
			for i, idx := range batch {
				for _, v := range results[i].Vulns {
					if m := cveIDRe.FindStringSubmatch(v.ID); m != nil {
						found[idx][m[1]] = true
					}
				}
				if tokens[idx] = results[i].NextPageToken; tokens[idx] != "" {
					next = append(next, idx)
				}
			}
		}
		todo = next
	}
	return found, nil
}

type osvBatchResult struct {
	Vulns []struct {
		ID string `json:"id"`
	} `json:"vulns"`
	NextPageToken string `json:"next_page_token"`
}

func osvPost(ctx context.Context, queries []osvQuery) ([]osvBatchResult, error) {
	body, err := json.Marshal(map[string]any{"queries": queries})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, osvBatchURL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := osvClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("osv: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 200))
		return nil, fmt.Errorf("osv: %s: %s", res.Status, msg)
	}
	var out struct {
		Results []osvBatchResult `json:"results"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 32<<20)).Decode(&out); err != nil {
		return nil, fmt.Errorf("osv: decode: %w", err)
	}
	if len(out.Results) != len(queries) {
		return nil, fmt.Errorf("osv: got %d results for %d queries", len(out.Results), len(queries))
	}
	return out.Results, nil
}

// ---- dnf ----------------------------------------------------------------------

func cvesDnf(ctx context.Context) ([]generated.CvePackage, error) {
	// Fedora doesn't link its advisories to CVEs, it only names them in the text.
	// --with-cve silently finds nothing there, which would look like "all safe".
	osRelease, _ := os.ReadFile("/etc/os-release")
	fedora := regexp.MustCompile(`(?m)^ID="?fedora"?$`).Match(osRelease)
	args, parse := []string{"list", "--updates", "--with-cve"}, parseUpdateinfo
	if fedora {
		args, parse = []string{"info", "--updates", "--security"}, parseAdvisoryText
	}
	out, err := runCmd(ctx, false, "dnf", append([]string{"-q", "updateinfo"}, args...)...)
	if err != nil {
		return nil, fmt.Errorf("dnf updateinfo: %w: %s", err, tail(out, 300))
	}
	rows := parse(string(out))
	if len(rows) == 0 {
		return nil, nil
	}

	// Installed version + source rpm, so curl and libcurl become one entry.
	// rpm exits non-zero if any name is not installed; the rest is still valid.
	args = []string{"-q", "--qf", "%{NAME}\t%{VERSION}-%{RELEASE}\t%{SOURCERPM}\n", "--"}
	asked := map[string]bool{}
	for _, r := range rows {
		if !asked[r.name] {
			asked[r.name] = true
			args = append(args, r.name)
		}
	}
	info, _ := runCmd(ctx, false, "rpm", args...)
	pkgs := groupBySource(rows, string(info))
	if len(pkgs) == 0 {
		return nil, fmt.Errorf("rpm -q knows none of the packages in the advisories: %s", tail(info, 300))
	}
	return pkgs, nil
}

type rpmCve struct{ name, version, cve string }

var (
	advisoryStartRe = regexp.MustCompile(`(?m)^Name\s*:`)
	cveInTextRe     = regexp.MustCompile(`CVE-\d{4}-\d{4,}`)
)

// parseAdvisoryText reads dnf5 `updateinfo info`: every CVE named in an advisory
// applies to every package it lists (groupBySource drops those not installed).
func parseAdvisoryText(out string) []rpmCve {
	var rows []rpmCve
	for _, advisory := range advisoryStartRe.Split(out, -1) {
		cves := cveInTextRe.FindAllString(advisory, -1)
		if len(cves) == 0 {
			continue
		}
		for _, f := range strings.Fields(advisory) {
			m := nevraRe.FindStringSubmatch(f)
			if m == nil {
				continue
			}
			for _, c := range cves {
				rows = append(rows, rpmCve{m[1], m[2], c})
			}
		}
	}
	return rows
}

// parseUpdateinfo reads `updateinfo list` rows: any line with a CVE id and a NEVRA.
func parseUpdateinfo(out string) []rpmCve {
	var rows []rpmCve
	for _, line := range strings.Split(out, "\n") {
		var r rpmCve
		for _, f := range strings.Fields(line) {
			if m := cveIDRe.FindStringSubmatch(f); m != nil {
				r.cve = m[1]
			} else if m := nevraRe.FindStringSubmatch(f); m != nil {
				r.name, r.version = m[1], m[2]
			}
		}
		if r.cve != "" && r.name != "" {
			rows = append(rows, r)
		}
	}
	return rows
}

func groupBySource(rows []rpmCve, rpmInfo string) []generated.CvePackage {
	type installed struct{ version, source string }
	byName := map[string]installed{}
	for _, line := range strings.Split(rpmInfo, "\n") {
		if f := strings.Split(line, "\t"); len(f) == 3 {
			src := f[0]
			if m := srpmRe.FindStringSubmatch(f[2]); m != nil {
				src = m[1]
			}
			byName[f[0]] = installed{f[1], src}
		}
	}
	bySource := map[string]*generated.CvePackage{}
	cves := map[string]map[string]bool{}
	for _, r := range rows {
		inst, ok := byName[r.name]
		if !ok {
			continue // an advisory also lists subpackages this host doesn't have
		}
		src := inst.source
		if bySource[src] == nil {
			bySource[src] = &generated.CvePackage{Name: src, Current: inst.version}
			cves[src] = map[string]bool{}
		}
		bySource[src].FixedVersion = r.version // advisories are listed oldest first
		cves[src][r.cve] = true
	}
	var pkgs []generated.CvePackage
	for src, p := range bySource {
		p.Cves = fixedCves(cves[src], nil)
		pkgs = append(pkgs, *p)
	}
	return pkgs
}
