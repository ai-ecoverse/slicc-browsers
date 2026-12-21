package integration

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"os"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	browsers "github.com/ai-ecoverse/slicc-browsers"
	"github.com/ai-ecoverse/slicc-browsers/engine"
	"github.com/tetratelabs/wazero"
)

func TestProjectSealedPayload(t *testing.T) {
	e := engine.Default()
	params := json.RawMessage(`{"frameId":"f","requestId":"q","request":{"url":"https://example.test/private","headers":{"Cookie":"fixture"}}}`)
	projected, err := e.ProjectSealedPayload("Network.requestWillBeSent", params)
	if err != nil || string(projected) != `{"frameId":"f","request":{"headers":{},"url":"https://example.test"},"requestId":"q"}` {
		t.Fatal(string(projected), err)
	}
	if p, err := e.ProjectSealedPayload("Runtime.bindingCalled", params); err != nil || p != nil {
		t.Fatal(string(p), err)
	}
}

func TestStartupScript(t *testing.T) {
	var v struct {
		Startup struct {
			Options         browsers.StartupOptions
			Source, Fnv1a64 string
			Catalogs        []struct{ ID, Catalog, Fnv1a64 string }
		}
	}
	if err := json.Unmarshal(browsers.EngineVectorsJSON(), &v); err != nil {
		t.Fatal(err)
	}
	check := func(t *testing.T, options browsers.StartupOptions, digest string) {
		t.Helper()
		text, err := browsers.StartupScript(v.Startup.Source, options)
		if err != nil {
			t.Fatal(err)
		}
		h := fnv.New64a()
		h.Write([]byte(text))
		if fmt.Sprintf("%016x", h.Sum64()) != digest {
			t.Fatal("startup digest differs")
		}
	}
	check(t, v.Startup.Options, v.Startup.Fnv1a64)
	for _, row := range v.Startup.Catalogs {
		t.Run(row.ID, func(t *testing.T) {
			options := v.Startup.Options
			options.Catalog = row.Catalog
			check(t, options, row.Fnv1a64)
		})
	}
	if _, err := browsers.StartupScript("", browsers.StartupOptions{}); err == nil {
		t.Fatal("missing installation credentials accepted")
	}
}

func decisions(t *testing.T, e *engine.Engine, raw []byte) {
	t.Helper()
	var v browsers.ProtectedVectors
	if err := json.Unmarshal(raw, &v); err != nil {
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
		if r.ReadOnly != nil {
			check(r.URL, *r.ReadOnly)(e.URLReadOnly(r.URL))
		}
		h, err := e.HAR(r.URL)
		if err != nil || (h == engine.Exclude) != r.Protected {
			t.Fatalf("HAR %q: %s %v", r.URL, h, err)
		}
	}
	for _, r := range v.ForeignWorlds {
		check(r.Origin, r.Foreign)(e.ForeignWorld(r.Origin))
		check(r.Origin, r.ExtensionFrame)(e.ExtensionFrame(r.Origin))
	}
	for _, r := range v.ZoneHosts {
		check(r.Host, r.Protected)(e.ZoneHost(r.Host))
	}
	if len(v.CredentialHosts) == 0 {
		t.Fatal("no credentialHosts vectors")
	}
	for _, r := range v.CredentialHosts {
		check(r.URL, r.Credential)(e.CredentialHost(r.URL))
	}
	for _, r := range v.InheritingURLs {
		check(r.URL, r.Inheriting)(e.Inheriting(r.URL))
	}
	for _, r := range v.CookieDomains {
		check(r.Domain, r.Protected)(e.CookieDomain(r.Domain))
	}
	for _, r := range v.StorageKeys {
		if r.Role != "" {
			c, err := e.StorageKeyClass(r.Key)
			if err != nil || string(c.Role) != r.Role || c.Protected != r.Protected {
				t.Fatalf("storageKeyClass(%q): %v, %v", r.Key, c, err)
			}
		}
		got, err := e.StorageKey(r.Key)
		check(r.Key, r.Protected)(got.Protected, err)
	}
	for _, r := range v.Kept {
		check(r.URL, r.Kept)(e.Kept(r.URL))
	}
	var targets struct {
		Targets, Frames []struct {
			engine.ReadTargetFacts
			Sealed    bool
			Origin    *string
			Role      engine.Role
			Protected bool
		}
		KeptTargets []struct {
			engine.TargetFacts
			Kept bool
		}
	}
	if err := json.Unmarshal(raw, &targets); err != nil {
		t.Fatal(err)
	}
	for _, r := range append(targets.Targets, targets.Frames...) {
		if r.OriginRead == "" {
			check(r.URL, r.Protected)(e.Target(r.TargetFacts))
			check(r.URL, r.Protected)(e.Frame(r.TargetFacts))
		}
		target, err := e.TargetDocumentClass(r.ReadTargetFacts)
		check(r.URL, r.Protected)(target.Protected, err)
		check(r.URL, r.Sealed)(e.SealedRead(r.ReadTargetFacts))
		frame, err := e.FrameDocumentClass(r.ReadTargetFacts)
		check(r.URL, r.Protected)(frame.Protected, err)
		if r.Origin != nil && !reflect.DeepEqual(target.Origin, r.Origin) {
			t.Fatalf("%s: expected origin %q; class %+v", r.URL, *r.Origin, target)
		}
		if frame.Sealed != r.Sealed || !reflect.DeepEqual(frame, target) || (r.Role != "" && frame.Role != r.Role) {
			t.Fatalf("%s: frame %+v, target %+v, expected role %q", r.URL, frame, target, r.Role)
		}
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
	check("broken", true)(e.Unparseable("broken"))
	check("broken", false)(e.URLReadOnly("broken"))
	check("extension", true)(e.ExtensionFrame("chrome-extension://example/"))
}

func TestEngineMemoIsolation(t *testing.T) {
	const url = "https://extra.test/page"
	first := engine.New(engine.Config{ExtraOrigins: []string{"https://extra.test"}})
	second := engine.New(engine.Config{})
	t.Cleanup(func() {
		if err := second.Close(); err != nil {
			t.Error(err)
		}
	})
	for range 2 {
		protected, err := first.URL(url)
		if err != nil || !protected {
			t.Fatal(protected, err)
		}
		protected, err = second.URL(url)
		if err != nil || protected {
			t.Fatal(protected, err)
		}
		class, err := first.URLClass(url)
		if err != nil || class.Origin == nil || *class.Origin != "https://extra.test" {
			t.Fatal(class, err)
		}
		*class.Origin = "modified by caller"
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := first.URL(url); err == nil {
		t.Fatal("memo used after close")
	}
}

func TestExtraOriginConfigErrors(t *testing.T) {
	var rows browsers.ProtectedVectorsWithConfigErrors
	if err := json.Unmarshal(browsers.ProtectedJSON(), &rows); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows.ConfigErrors {
		config := engine.Config{ExtraOrigins: row.ExtraOrigins}
		if e, err := engine.NewChecked(config); e != nil || err == nil || !strings.Contains(err.Error(), row.Error) {
			t.Fatalf("checked: %v, %v", e, err)
		}
		e := engine.New(config)
		for range 2 {
			if guarded, err := e.CookieDomain("example.com"); !guarded || err == nil || !strings.Contains(err.Error(), row.Error) {
				t.Fatalf("lazy: %t, %v", guarded, err)
			}
		}
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
	}
	e, err := engine.NewChecked(engine.Config{ExtraOrigins: []string{"https://app.example.test"}})
	if err != nil {
		t.Fatal(err)
	}
	if guarded, err := e.CookieDomain("example.test"); !guarded || err != nil {
		t.Fatal(guarded, err)
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestEngineDoesNotMemoizeErrors(t *testing.T) {
	valid := engine.New(engine.Config{})
	invalid := engine.New(engine.Config{Catalog: "{}"})
	t.Cleanup(func() {
		if err := valid.Close(); err != nil {
			t.Error(err)
		}
		if err := invalid.Close(); err != nil {
			t.Error(err)
		}
	})
	const url = "https://ordinary.example"
	warm := testing.AllocsPerRun(5, func() {
		if ok, err := valid.URL(url); err != nil || ok {
			t.Fatal(ok, err)
		}
	})
	retries := testing.AllocsPerRun(5, func() {
		if refuse, err := invalid.URL(url); err == nil || !refuse {
			t.Fatal("expected initialization error")
		}
	})
	if retries <= 2*warm {
		t.Fatalf("short request reused a failure: %.0f allocations, successful hit %.0f", retries, warm)
	}
}

func TestEngineMemoAvoidsRepeatedInterpretation(t *testing.T) {
	e := engine.New(engine.Config{RuntimeConfig: wazero.NewRuntimeConfigInterpreter()})
	t.Cleanup(func() {
		if err := e.Close(); err != nil {
			t.Error(err)
		}
	})
	var urls [16]string
	for i := range urls {
		urls[i] = fmt.Sprintf("https://www.sliccy.ai/page/%02d", i)
	}
	check := func(url string) {
		if ok, err := e.URL(url); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
	i := 0
	cold := testing.AllocsPerRun(10, func() { i++; check(urls[i]) })
	warm := testing.AllocsPerRun(10, func() { check(urls[1]) })
	if warm >= cold/2 {
		t.Fatalf("repeated URL allocations %.1f, uncached %.1f", warm, cold)
	}
}

func BenchmarkEngineInterpreterURL(b *testing.B) {
	const prefix = "https://www.sliccy.ai/page/"
	for _, warm := range []bool{false, true} {
		name := "cold"
		if warm {
			name = "warm"
		}
		b.Run(name, func(b *testing.B) {
			e := engine.New(engine.Config{RuntimeConfig: wazero.NewRuntimeConfigInterpreter()})
			b.Cleanup(func() {
				if err := e.Close(); err != nil {
					b.Error(err)
				}
			})
			urls := make([]string, 4097)
			for i := range urls {
				urls[i] = fmt.Sprintf("%s%04d", prefix, i)
			}
			if _, err := e.URL(urls[0]); err != nil {
				b.Fatal(err)
			}
			i := 0
			b.ReportAllocs()
			for b.Loop() {
				if !warm {
					i = (i + 1) % len(urls)
				}
				if ok, err := e.URL(urls[i]); err != nil || !ok {
					b.Fatal(ok, err)
				}
			}
		})
	}
}

func TestEngineDefaultRuntimeConfig(t *testing.T) {
	want := wazero.NewRuntimeConfig()
	if runtime.GOOS == "darwin" {
		want = wazero.NewRuntimeConfigInterpreter()
	}
	if !reflect.DeepEqual(engine.DefaultRuntimeConfig(), want) {
		t.Fatalf("unexpected default wazero runtime config on %s", runtime.GOOS)
	}
}

func TestEngineVectors(t *testing.T) {
	v, err := browsers.Protected()
	if err != nil {
		t.Fatal(err)
	}
	for _, cfg := range []engine.Config{{ExtraOrigins: v.Origins}, {RuntimeConfig: wazero.NewRuntimeConfigInterpreter(), ExtraOrigins: v.Origins}} {
		e := engine.New(cfg)
		t.Run("fresh", func(t *testing.T) { decisions(t, e, browsers.ProtectedJSON()) })
		t.Run("cached", func(t *testing.T) { decisions(t, e, browsers.ProtectedJSON()) })
		for key, want := range browsers.Default().Refusals {
			if got, err := e.Refusal(key); got != want || err != nil {
				t.Fatalf("refusal(%s): %q, %v; want %q", key, got, err, want)
			}
		}
		if _, err := e.Refusal("unknown"); err == nil {
			t.Fatal("accepted unknown refusal key")
		}
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestInvalidCustomRules(t *testing.T) {
	data, err := os.ReadFile("fixtures/invalid-engine-rules.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Field, Error string
		Value        any
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		var rules map[string]any
		if err := json.Unmarshal(browsers.CatalogJSON(), &rules); err != nil {
			t.Fatal(err)
		}
		parts := strings.Split("protectedOrigins."+c.Field, ".")
		node := rules
		for _, k := range parts[:len(parts)-1] {
			node = node[k].(map[string]any)
		}
		node[parts[len(parts)-1]] = c.Value
		catalog, err := json.Marshal(rules)
		if err != nil {
			t.Fatal(err)
		}
		e := engine.New(engine.Config{Catalog: string(catalog)})
		if _, err := e.Info(); err == nil || !strings.Contains(err.Error(), c.Error) {
			t.Fatalf("%s: %v", c.Field, err)
		}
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

func TestCredentialHostRefusals(t *testing.T) {
	custom := func(change func(po, zone map[string]any, seven map[string]any)) string {
		var c map[string]any
		if err := json.Unmarshal(browsers.CatalogJSON(), &c); err != nil {
			t.Fatal(err)
		}
		po := c["protectedOrigins"].(map[string]any)
		change(po, po["zones"].([]any)[0].(map[string]any), c["seven"].(map[string]any))
		b, err := json.Marshal(c)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	ntfy := "https://ntfy.sliccy.ai/"
	for name, row := range map[string]struct {
		config engine.Config
		url    string
		want   bool
	}{
		"the shipped catalog":         {engine.Config{}, ntfy, true},
		"the host as an extra origin": {engine.Config{ExtraOrigins: []string{"https://ntfy.sliccy.ai"}}, ntfy, false},
		"another origin on the host":  {engine.Config{ExtraOrigins: []string{"http://ntfy.sliccy.ai:8080"}}, ntfy, false},
		"the label back in the Seven role": {engine.Config{Catalog: custom(func(_, _, seven map[string]any) {
			seven["excludedLabels"] = slices.DeleteFunc(seven["excludedLabels"].([]any), func(l any) bool { return l == "ntfy" })
		})}, ntfy, false},
		"the label also unprotected": {engine.Config{Catalog: custom(func(_, zone, _ map[string]any) {
			zone["unprotectedLabels"] = append(zone["unprotectedLabels"].([]any), "ntfy")
		})}, ntfy, false},
		"the host listed in hosts": {engine.Config{Catalog: custom(func(po, _, _ map[string]any) {
			po["hosts"] = append(po["hosts"].([]any), "ntfy.sliccy.ai")
		})}, ntfy, false},
		"the labels removed": {engine.Config{Catalog: custom(func(_, zone, _ map[string]any) {
			delete(zone, "credentialLabels")
		})}, ntfy, false},
		"a Seven label listed": {engine.Config{Catalog: custom(func(_, zone, _ map[string]any) {
			zone["credentialLabels"] = []any{"ntfy", "seven"}
		})}, "https://seven.sliccy.ai/", false},
		"the vault host listed": {engine.Config{Catalog: custom(func(_, zone, _ map[string]any) {
			zone["credentialLabels"] = []any{"ntfy", "vault"}
		})}, "https://vault.sliccy.ai/", false},
	} {
		e, err := engine.NewChecked(row.config)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got, err := e.CredentialHost(row.url); got != row.want || err != nil {
			t.Errorf("%s: CredentialHost(%q) = %t, %v; want %t", name, row.url, got, err, row.want)
		}
		if got, err := e.URL(row.url); got != (name != "the label also unprotected") || err != nil {
			t.Errorf("%s: URL(%q) = %t, %v", name, row.url, got, err)
		}
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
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
	for _, predicate := range []func(string) (bool, error){e.URL, e.URLReadOnly, e.Unparseable, e.ForeignWorld, e.ExtensionFrame, e.CookieDomain} {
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
	if got, err := e.CredentialHost("https://ntfy.sliccy.ai/"); got || err == nil {
		t.Fatal("credential host on error")
	}
	if got, err := e.HAR(""); got != engine.Exclude || err == nil {
		t.Fatal("HAR included on error")
	}
	if got, err := e.URLClass(""); !got.Protected || got.Role != engine.Unparseable || err == nil {
		t.Fatal("ordinary class on error")
	}
	if got, err := e.StorageKey(""); !got.Protected || err == nil {
		t.Fatal("storage allowed on error")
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
