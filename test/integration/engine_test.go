package integration

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"strings"
	"sync"
	"testing"

	browsers "github.com/ai-ecoverse/slicc-browsers"
	"github.com/ai-ecoverse/slicc-browsers/engine"
	"github.com/tetratelabs/wazero"
)

func decisions(t *testing.T, e *engine.Engine) {
	t.Helper()
	v, err := browsers.Protected()
	if err != nil {
		t.Fatal(err)
	}
	check := func(input string, want bool) func(bool, error) {
		return func(got bool, err error) {
			t.Helper()
			if got != want || err != nil {
				t.Fatalf("%q: got %t, %v; want %t", input, got, err, want)
			}
		}
	}
	for _, r := range v.URLs {
		check(r.URL, r.Protected)(e.URL(r.URL))
		h, err := e.HAR(r.URL)
		if err != nil || (h == engine.Exclude) != r.Protected {
			t.Fatalf("HAR %q: %s %v", r.URL, h, err)
		}
	}
	for _, r := range v.CookieDomains {
		check(r.Domain, r.Protected)(e.CookieDomain(r.Domain))
	}
	for _, r := range v.StorageKeys {
		check(r.Key, r.Protected)(e.StorageKey(r.Key))
	}
	for _, r := range v.Kept {
		check(r.URL, r.Kept)(e.Kept(r.URL))
	}
	var targets struct {
		Targets []struct {
			engine.TargetFacts
			Protected bool
		}
		KeptTargets []struct {
			engine.TargetFacts
			Kept bool
		}
	}
	if err := json.Unmarshal(browsers.ProtectedJSON(), &targets); err != nil {
		t.Fatal(err)
	}
	for _, r := range targets.Targets {
		check(r.URL, r.Protected)(e.Target(r.TargetFacts))
	}
	for _, r := range targets.KeptTargets {
		check(r.URL, r.Kept)(e.KeptTarget(r.TargetFacts))
	}
	for _, url := range v.Origins {
		c, err := e.URLClass(url)
		if err != nil || !c.Protected || c.Role != engine.Extra || c.Origin == nil || *c.Origin != url {
			t.Fatalf("%s: %+v, %v", url, c, err)
		}
	}
	rows := browsers.Default().CredentialOrigins
	for _, u := range rows.Origins {
		check(u, true)(e.CredentialURL(u))
		check(u, true)(e.CredentialTopLevelSite(u))
		check(u, true)(e.CredentialStorageKey("https://other.test^0" + u))
	}
	hosts, err := e.CredentialHosts()
	if err != nil || len(hosts) != len(rows.Origins) {
		t.Fatalf("hosts %v, %v", hosts, err)
	}
	for _, host := range hosts {
		check(host, true)(e.CredentialCookieDomain("." + host))
	}
	if got, err := e.CredentialRefusal(); err != nil || got != rows.Refusal {
		t.Fatalf("refusal %q, %v", got, err)
	}
	check("broken", true)(e.Unparseable("broken"))
	check("broken", false)(e.URLReadOnly("broken"))
	check("extension", true)(e.ExtensionFrame("chrome-extension://example/"))
}

func TestEngineVectors(t *testing.T) {
	v, err := browsers.Protected()
	if err != nil {
		t.Fatal(err)
	}
	for _, cfg := range []engine.Config{{ExtraOrigins: v.Origins}, {RuntimeConfig: wazero.NewRuntimeConfigInterpreter(), ExtraOrigins: v.Origins}} {
		e := engine.New(cfg)
		decisions(t, e)
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestEngineConcurrent(t *testing.T) {
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() {
			url := "https://ordinary.example"
			want := i%2 == 0
			if want {
				url = "file:///"
			}
			for range 8 {
				if v, err := engine.Default().URL(url); err != nil || v != want {
					t.Errorf("%s: %t, %v", url, v, err)
					return
				}
			}
		})
	}
	wg.Wait()
	h := fnv.New64a()
	_, _ = h.Write(browsers.CatalogJSON())
	info, err := engine.Default().Info()
	if err != nil || info.ABI != 1 || info.CatalogSchema != browsers.Schema || info.Digest != fmt.Sprintf("%016x", h.Sum64()) {
		t.Fatalf("info: %+v, %v", info, err)
	}
}

func TestEngineErrors(t *testing.T) {
	e := engine.New(engine.Config{Catalog: "{}"})
	if refuse, err := e.URL("https://example.test"); !refuse || err == nil {
		t.Fatal("accepted an invalid catalog")
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := e.Info(); err == nil {
		t.Fatal("used a closed engine")
	}
	for _, predicate := range []func(string) (bool, error){e.URL, e.URLReadOnly, e.Unparseable, e.ExtensionFrame, e.CookieDomain, e.StorageKey, e.CredentialURL, e.CredentialCookieDomain, e.CredentialTopLevelSite, e.CredentialStorageKey} {
		if got, err := predicate(""); !got || err == nil {
			t.Fatal("nonrestrictive closed-engine predicate")
		}
	}
	facts := engine.TargetFacts{URL: "about:blank"}
	if got, err := e.Target(facts); !got || err == nil {
		t.Fatal("target allowed on error")
	}
	if got, err := e.Kept(""); got || err == nil {
		t.Fatal("kept on error")
	}
	if got, err := e.KeptTarget(facts); got || err == nil {
		t.Fatal("kept target on error")
	}
	if got, err := e.HAR(""); got != engine.Exclude || err == nil {
		t.Fatal("HAR included on error")
	}
	if got, err := e.URLClass(""); !got.Protected || got.Role != engine.Unparseable || err == nil {
		t.Fatal("ordinary class on error")
	}
	if got, err := e.CredentialRefusal(); !strings.HasPrefix(got, "slicc: refused:") || err == nil {
		t.Fatal("no refusal on error")
	}
	if err := engine.Default().Close(); err != nil {
		t.Fatal(err)
	}
	if got, err := engine.Default().URL("file:///"); err != nil || !got {
		t.Fatalf("Close disabled Default: %t, %v", got, err)
	}
	cfg := engine.Config{RuntimeConfig: wazero.NewRuntimeConfigInterpreter().WithMemoryLimitPages(64)}
	e = engine.New(cfg)
	if _, err := e.Info(); err != nil {
		t.Fatal(err)
	}
	if refuse, err := e.URL(strings.Repeat("x", 5<<20)); !refuse || err == nil {
		t.Fatal("expected an allocation trap")
	}
	if got, err := e.URL("file:///"); err != nil || !got {
		t.Fatalf("after trap: %t, %v", got, err)
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
}
