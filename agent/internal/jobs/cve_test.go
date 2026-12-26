package jobs

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestNormalizeSource(t *testing.T) {
	cases := []struct {
		bin, binVer, src, srcVer string
		want                     srcPkg
		ok                       bool
	}{
		{"libssl3t64", "3.0.13-0ubuntu3", "openssl", "3.0.13-0ubuntu3", srcPkg{"openssl", "3.0.13-0ubuntu3"}, true},
		{"linux-image-generic", "6.8.0-31.31", "linux-meta", "6.8.0-31.31", srcPkg{"linux", "6.8.0-31.31"}, true},
		{"linux-image-generic", "5.15.0.112.112", "linux-meta", "5.15.0.112.112", srcPkg{"linux", "5.15.0-112.9999"}, true},
		{"linux-image-generic-hwe-22.04", "6.8.0-60.63~22.04.1", "linux-meta-hwe-6.8", "6.8.0-60.63~22.04.1", srcPkg{"linux-hwe-6.8", "6.8.0-60.63~22.04.1"}, true},
		{"linux-image-amd64", "6.1.76-1", "linux-signed-amd64", "6.1.76+1", srcPkg{"linux", "6.1.76-1"}, true},
		{"linux-libc-dev", "6.8.0-31.31", "linux", "6.8.0-31.31", srcPkg{}, false},
		{"linux-firmware", "1", "linux-firmware", "1", srcPkg{"linux-firmware", "1"}, true},
	}
	for _, c := range cases {
		if got, ok := normalizeSource(c.bin, c.binVer, c.src, c.srcVer); got != c.want || ok != c.ok {
			t.Errorf("%s %s: got %v %v, want %v %v", c.bin, c.binVer, got, ok, c.want, c.ok)
		}
	}
}

func TestParseAptShow(t *testing.T) {
	got := parseAptShow("Package: login\nSource: shadow\nVersion: 1:4.13\n\nPackage: sudo\nVersion: 1.9\n\nPackage: libx\nSource: x (2.0)\nVersion: 2.0+b1\n")
	want := map[string]srcPkg{"login": {"shadow", "1:4.13"}, "sudo": {"sudo", "1.9"}, "libx": {"x", "2.0"}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v want %v", got, want)
	}
}

func TestOsvEcosystem(t *testing.T) {
	if e, err := osvEcosystem("ID=ubuntu\nVERSION_ID=\"24.04\"\n"); err != nil || e != "Ubuntu:24.04" {
		t.Errorf("ubuntu: %q %v", e, err)
	}
	if e, err := osvEcosystem("ID=debian\nVERSION_ID=\"12\"\n"); err != nil || e != "Debian:12" {
		t.Errorf("debian: %q %v", e, err)
	}
	if _, err := osvEcosystem("ID=linuxmint\nVERSION_ID=\"22\"\n"); err == nil {
		t.Error("derivatives must be unsupported, not guessed")
	}
}

func TestOsvAffectedFollowsPages(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Queries []osvQuery }
		_ = json.NewDecoder(r.Body).Decode(&body)
		var res []map[string]any
		for _, q := range body.Queries {
			switch {
			case q.Version == "2":
				res = append(res, map[string]any{"vulns": []any{map[string]any{"id": "UBUNTU-CVE-2024-0002"}}})
			case q.PageToken == "":
				res = append(res, map[string]any{"vulns": []any{map[string]any{"id": "UBUNTU-CVE-2024-0001"}, map[string]any{"id": "USN-1-1"}}, "next_page_token": "p2"})
			default:
				res = append(res, map[string]any{"vulns": []any{map[string]any{"id": "UBUNTU-CVE-2024-0002"}, map[string]any{"id": "CVE-2024-0003"}}})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"results": res})
	}))
	defer srv.Close()
	defer func(u string) { osvBatchURL = u }(osvBatchURL)
	osvBatchURL = srv.URL
	got, err := osvAffected(context.Background(), "Ubuntu:24.04", []srcPkg{{"a", "1"}, {"a", "2"}})
	if err != nil {
		t.Fatal(err)
	}
	if fixed := fixedCves(got[0], got[1]); !reflect.DeepEqual(fixed, []string{"CVE-2024-0001", "CVE-2024-0003"}) {
		t.Errorf("fixed = %v", fixed)
	}
}

func TestDnfGrouping(t *testing.T) {
	rows := parseUpdateinfo("RHSA-2026:1 Important/Sec. curl-7.76.1-44.el9.aarch64\n" +
		"CVE-2026-11856 Important/Sec. curl-7.76.1-44.el9.aarch64\n" +
		"CVE-2026-11856 Important/Sec. libcurl-7.76.1-44.el9.aarch64\n" +
		"CVE-2026-1965  Important/Sec. libcurl-7.76.1-45.el9.aarch64\n")
	got := groupBySource(rows, "curl\t7.76.1-40.el9\tcurl-7.76.1-40.el9.src.rpm\nlibcurl\t7.76.1-40.el9\tcurl-7.76.1-40.el9.src.rpm\npackage foo is not installed\n")
	if len(got) != 1 || got[0].Name != "curl" || got[0].Current != "7.76.1-40.el9" || got[0].FixedVersion != "7.76.1-45.el9" || len(got[0].Cves) != 2 {
		t.Errorf("got %+v", got)
	}
}

func TestFedoraAdvisoryText(t *testing.T) {
	rows := parseAdvisoryText(`Name        : FEDORA-2026-1
Severity    : Important
Description : - fix token leak (CVE-2026-3783)
            : - fix proxy reuse (CVE-2026-3784)
Collection  :
  Packages  : curl-8.11.1-8.fc42.src
            : curl-debuginfo-8.11.1-8.fc42.aarch64
            : libcurl-8.11.1-8.fc42.aarch64

Name        : FEDORA-2026-2
Description : no ids here
  Packages  : vim-data-2:9.2.390-1.fc42.noarch
`)
	got := groupBySource(rows, "libcurl\t8.11.1-5.fc42\tcurl-8.11.1-5.fc42.src.rpm\npackage curl-debuginfo is not installed\n")
	if len(got) != 1 || got[0].Name != "curl" || len(got[0].Cves) != 2 || got[0].FixedVersion != "8.11.1-8.fc42" {
		t.Errorf("got %+v", got)
	}
}

func TestAdvisoryTextCannotInjectOptions(t *testing.T) {
	rows := parseAdvisoryText("Name : X\nDescription : CVE-2026-0001 --pipe=id-1-1.x86_64 -e-1-1.noarch\n  Packages : gtk+-3.0-1.fc42.x86_64\n")
	if len(rows) != 1 || rows[0].name != "gtk+" {
		t.Errorf("got %+v", rows)
	}
}
