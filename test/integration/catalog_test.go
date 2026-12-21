package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	sliccbrowsers "github.com/ai-ecoverse/slicc-browsers"
	"github.com/ai-ecoverse/slicc-browsers/engine"
)

func decode(t *testing.T, b []byte) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestIsSevenLabel(t *testing.T) {
	seven := sliccbrowsers.Default().Seven
	for _, label := range []string{"seven", "www", "link-websockets", "lease", "pilot", "lease-pilot2", "my-lease-pilot", "lease-pilots", "lease--pilot", "pilot-lease", "lease-pilot-x", "ntfy2", "ntfy-x", "xntfy", "ntf", "main--ntfy", "ntfy--seven"} {
		if !seven.IsSevenLabel(label) {
			t.Errorf("IsSevenLabel(%q) = false, want true", label)
		}
	}
	for _, label := range []string{"", "vault", "vault-preview", "get", "mcpcat", "echo", "vault-feature-x", "lease-pilot", "ntfy"} {
		if seven.IsSevenLabel(label) {
			t.Errorf("IsSevenLabel(%q) = true, want false", label)
		}
	}
}

func TestSevenWithoutPrefixesRoundTrips(t *testing.T) {
	original := []byte(`{"originScheme":"https","originHostPattern":"^x$","excludedLabels":["www"],"sitePattern":"s","switches":[],"disabledFeatures":[],"prefs":[],"discardExceptions":[],"cleanExit":[]}`)
	var s sliccbrowsers.Seven
	if err := json.Unmarshal(original, &s); err != nil {
		t.Fatal(err)
	}
	if len(s.ExcludedLabelPrefixes) != 0 {
		t.Fatalf("expected nil/empty prefixes, got %v", s.ExcludedLabelPrefixes)
	}
	back, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decode(t, back), decode(t, original)) {
		t.Fatalf("round-trip failed:\n  got  %s\n  want %s", back, original)
	}
	if s.IsSevenLabel("vault") != true {
		t.Error("IsSevenLabel(vault) should be true without excludedLabelPrefixes")
	}
}

func TestTheTypedCatalogCoversEveryField(t *testing.T) {
	d := json.NewDecoder(bytes.NewReader(sliccbrowsers.CatalogJSON()))
	d.DisallowUnknownFields()
	var c sliccbrowsers.CatalogWithCommandScope
	if err := d.Decode(&c); err != nil {
		t.Fatal(err)
	}
	back, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decode(t, back), decode(t, sliccbrowsers.CatalogJSON())) {
		t.Fatal("catalog.json does not round-trip through the Go types")
	}
	def := sliccbrowsers.Default()
	if def.Schema != sliccbrowsers.Schema || len(def.Browsers) != len(c.Browsers) {
		t.Fatalf("Default: schema %d, %d browsers", def.Schema, len(def.Browsers))
	}
	if def.Priority("chrome") != 0 || def.Priority("edge") != 1 || def.Priority("nope") != len(def.Browsers) {
		t.Fatal("Priority follows the catalog order")
	}
	if b, ok := def.Browser("chromium"); !ok || b.Linux.Snap != "chromium" {
		t.Fatalf("Browser(chromium) = %+v, %v", b, ok)
	}
	if _, err := sliccbrowsers.Parse([]byte(`{"schema":2}`)); err == nil {
		t.Fatal("Parse accepts schema 2")
	}
}

func TestTheSchemasAreEmbedded(t *testing.T) {
	for name, b := range map[string][]byte{"catalog": sliccbrowsers.CatalogSchemaJSON(), "browsers": sliccbrowsers.BrowsersSchemaJSON()} {
		v, ok := decode(t, b).(map[string]any)
		if !ok || !strings.HasSuffix(v["$id"].(string), "/schema/"+name+".schema.json") {
			t.Fatalf("%s schema: %v", name, v["$id"])
		}
	}
}

type layoutVector struct {
	OS           string              `json:"os"`
	Home         string              `json:"home"`
	Env          map[string]string   `json:"env"`
	Tokens       map[string]*string  `json:"tokens"`
	UserDataDirs map[string][]string `json:"userDataDirs"`
	Expand       map[string]string   `json:"expand"`
}

func TestLayoutsMatchTheSharedVectors(t *testing.T) {
	b, err := os.ReadFile("layout.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors []layoutVector
	if err := json.Unmarshal(b, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, v := range vectors {
		l := sliccbrowsers.Layout{OS: v.OS, Home: v.Home, Getenv: func(k string) string { return v.Env[k] }}
		for tok, want := range v.Tokens {
			got, ok := l.Token(tok)
			if want == nil {
				if ok {
					t.Errorf("%s %s = %q, want none", v.OS, tok, got)
				}
				continue
			}
			if !ok || got != *want {
				t.Errorf("%s %s = %q, want %q", v.OS, tok, got, *want)
			}
		}
		for id, want := range v.UserDataDirs {
			if got := l.UserDataDirs(id); !slices.Equal(got, want) {
				t.Errorf("%s %s dirs = %q, want %q", v.OS, id, got, want)
			}
		}
		for in, want := range v.Expand {
			if got := l.Expand(in); got != want {
				t.Errorf("%s Expand(%q) = %q, want %q", v.OS, in, got, want)
			}
		}
	}
}

func TestEveryCaseExpandsOnEveryOSItRunsOn(t *testing.T) {
	cases, err := sliccbrowsers.Corpus()
	if err != nil || len(cases) == 0 {
		t.Fatalf("corpus: %v, %d cases", err, len(cases))
	}
	all := []string{
		sliccbrowsers.NeedUserDataDirs, sliccbrowsers.NeedProfiles, sliccbrowsers.NeedFlag, sliccbrowsers.NeedProcess,
		sliccbrowsers.NeedProbe, sliccbrowsers.NeedOrigins, sliccbrowsers.NeedInstalled, sliccbrowsers.NeedSix,
	}
	for _, c := range cases {
		for _, goos := range []string{"darwin", "linux", "windows"} {
			if !c.Runs(goos, all...) {
				continue
			}
			home := "/h"
			if goos == "windows" {
				home = `C:\h`
			}
			l := sliccbrowsers.Layout{OS: goos, Home: home}
			for path := range c.Files(l) {
				if strings.Contains(path, "{") || !strings.HasPrefix(path, home) {
					t.Errorf("%s %s: file %q", c.Name, goos, path)
				}
			}
			exp, err := c.ExpectedJSON(l)
			if err != nil || bytes.Contains(exp, []byte("{home}")) || bytes.Contains(exp, []byte("{sevenProfiles}")) || bytes.Contains(exp, []byte("{sixProfiles}")) {
				t.Errorf("%s %s: expected %s, %v", c.Name, goos, exp, err)
			}
			if n := strings.Count(c.PSOutput(l, 77), "\n"); n != len(c.Input.Processes) {
				t.Errorf("%s: %d ps lines", c.Name, n)
			}
			var rows []map[string]any
			if err := json.Unmarshal([]byte(c.CIMOutput(l, 77)), &rows); err != nil || len(rows) != len(c.Input.Processes)+1 {
				t.Errorf("%s: CIM %v, %d rows", c.Name, err, len(rows))
			}
		}
	}
}

func TestTheFakeServesOnlyItsPorts(t *testing.T) {
	cases, _ := sliccbrowsers.Corpus()
	i := slices.IndexFunc(cases, func(c sliccbrowsers.Case) bool { return c.Name == "dedupe" })
	if i < 0 {
		t.Fatal("no dedupe case")
	}
	c := cases[i]
	client := &http.Client{Transport: c.Transport()}
	get := func(url string) (int, string, error) {
		resp, err := client.Get(url)
		if err != nil {
			return 0, "", err
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b), nil
	}
	if code, body, err := get("http://localhost:9391/json/version"); err != nil || code != 200 || !strings.Contains(body, "/devtools/browser/d1") {
		t.Fatalf("version: %d %q %v", code, body, err)
	}
	if code, _, err := get("http://127.0.0.1:9391/json/new"); err != nil || code != 404 {
		t.Fatalf("other path: %d %v", code, err)
	}
	if _, _, err := get("http://127.0.0.1:1/json/version"); err == nil {
		t.Fatal("an unlisted port answers")
	}
	if conn, err := c.DialContext(context.Background(), "tcp", "127.0.0.1:9392"); err != nil {
		t.Fatal(err)
	} else {
		_ = conn.Close()
	}
	if _, err := c.DialContext(context.Background(), "tcp", "127.0.0.1:9222"); err == nil {
		t.Fatal("9222 is never fake")
	}
}

func TestTheProtectedVectorsParse(t *testing.T) {
	d := json.NewDecoder(bytes.NewReader(sliccbrowsers.ProtectedJSON()))
	d.DisallowUnknownFields()
	var raw sliccbrowsers.ProtectedVectorsWithConfigErrors
	if err := d.Decode(&raw); err != nil {
		t.Fatal(err)
	}
	v, err := sliccbrowsers.Protected()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(*v, raw.ProtectedVectors) || len(raw.ConfigErrors) == 0 || len(v.Origins) == 0 || len(v.URLs) == 0 || len(v.Targets) == 0 || len(v.CookieDomains) == 0 || len(v.StorageKeys) == 0 {
		t.Fatalf("vectors: %+v", v)
	}
	openers := []string{"", sliccbrowsers.OpenerProtected, sliccbrowsers.OpenerUnprotected, sliccbrowsers.OpenerUnknown}
	for _, tv := range v.Targets {
		if !slices.Contains(openers, tv.Opener) {
			t.Fatalf("target vector %+v has opener %q", tv, tv.Opener)
		}
	}
	po := sliccbrowsers.Default().ProtectedOrigins
	if po.ErrorPage != v.ErrorPage || po.ErrorPage.URL != "chrome-error://chromewebdata/" || po.ErrorPage.Target != "ownOrigin" || po.ErrorPage.Redact != "origin" {
		t.Fatalf("error-page rule: %+v / %+v", po.ErrorPage, v.ErrorPage)
	}
	if po.Unparseable != "protected" || v.Unparseable != po.Unparseable || v.UnparseableRefusal != po.UnparseableRefusal || po.UnparseableRefusal != "slicc: refused: slicc can't parse this URL, so it could be a protected page" {
		t.Fatalf("unparseable rule: %+v / %+v", po, v)
	}
	if len(po.Domains) != 0 || !slices.Contains(po.Hosts, "vault.sliccy.ai") || len(po.Zones) != 1 || po.Zones[0].Domain != "sliccy.ai" || !slices.Contains(po.Schemes, "https") || po.Refusal != "slicc: refused: target is on seven's origin" {
		t.Fatalf("protectedOrigins: %+v", po)
	}
	ef := po.ExtensionFrames
	if !slices.Equal(ef.Schemes, []string{"chrome-extension"}) || !slices.Contains(ef.WhenShown, "Page.captureScreenshot") || !slices.Contains(ef.WhenShown, "Input.dispatchMouseEvent") || !slices.Contains(ef.WhilePresent, "Page.startScreencast") || !strings.Contains(ef.ShownRefusal, "showing or focused") || !strings.Contains(ef.PresentRefusal, "chrome-extension://") {
		t.Fatalf("extensionFrames: %+v", ef)
	}
	s, ok := decode(t, sliccbrowsers.ProtectedSchemaJSON()).(map[string]any)
	if !ok || !strings.HasSuffix(s["$id"].(string), "/schema/protected.schema.json") {
		t.Fatalf("protected schema: %v", s["$id"])
	}
	reports := map[string]bool{}
	for _, tv := range v.Targets {
		o := tv.ContextOrigin
		if o == "" {
			continue
		}
		reports[o] = true
		if slices.Contains(po.Inheriting, tv.URL) && strings.HasPrefix(strings.ToLower(o), "about:") && tv.Protected {
			t.Fatalf("opaque context origin: %+v", tv)
		}
	}
	if !reports["://"] || !reports["about://"] {
		t.Fatalf("context origins: %v", reports)
	}
	spellings := map[string]bool{
		"AbOuT:blank":   false,
		"about:":        false,
		"abouT:":        false,
		"about:\n":      false,
		"about://\n":    false,
		"about://\r":    false,
		"about://\t":    false,
		"about:blank ":  false,
		"about://x\x00": false,
		"about:%20":     false,
		"null":          false,
	}
	for o, want := range spellings {
		n := 0
		for _, tv := range v.Targets {
			if tv != (sliccbrowsers.TargetVector{URL: "about:blank", ContextOrigin: o, Protected: tv.Protected}) {
				continue
			}
			n++
			if tv.Protected != want {
				t.Fatalf("target vector %+v: want protected %v", tv, want)
			}
		}
		if n != 1 {
			t.Fatalf("context origin %q: %d about:blank target vectors, want 1", o, n)
		}
	}
}

var plainURL = regexp.MustCompile(`^https?://([A-Za-z0-9._-]*\.[A-Za-z]{2,}\.?)(?::[0-9]{1,4})?(?:[/?#][^\s\\]*)?$`)

func TestTheZonesParseAndMatch(t *testing.T) {
	po := sliccbrowsers.Default().ProtectedOrigins
	want := []sliccbrowsers.ProtectedZone{{Domain: "sliccy.ai", UnprotectedLabels: []string{"get", "mcpcat", "echo", "lease-pilot"}, CredentialLabels: []string{"ntfy"}}}
	if !reflect.DeepEqual(po.Zones, want) || len(po.Domains) != 0 || !slices.Equal(po.Hosts, []string{"vault.sliccy.ai"}) {
		t.Fatalf("protectedOrigins: domains %q, hosts %q, zones %+v", po.Domains, po.Hosts, po.Zones)
	}
	v, err := sliccbrowsers.Protected()
	if err != nil {
		t.Fatal(err)
	}
	var extra []string
	for _, o := range v.Origins {
		u, err := url.Parse(o)
		if err != nil {
			t.Fatal(err)
		}
		extra = append(extra, u.Hostname())
	}
	for _, c := range v.CookieDomains {
		if got := po.ProtectsCookieDomain(c.Domain, extra...); got != c.Protected {
			t.Errorf("ProtectsCookieDomain(%q) = %v, want %v", c.Domain, got, c.Protected)
		}
	}
	n := 0
	for _, u := range v.URLs {
		m := plainURL.FindStringSubmatch(u.URL)
		if m == nil || slices.Contains(extra, strings.TrimSuffix(strings.ToLower(m[1]), ".")) {
			continue
		}
		unparseable, err := engine.Default().Unparseable(u.URL)
		if err != nil {
			t.Fatalf("Unparseable(%q): %v", u.URL, err)
		}
		if unparseable {
			continue
		}
		n++
		if got := po.ProtectsHost(m[1]); got != u.Protected {
			t.Errorf("ProtectsHost(%q) for %q = %v, want %v", m[1], u.URL, got, u.Protected)
		}
	}
	if n < 50 {
		t.Fatalf("only %d plain url vectors", n)
	}
	for host, protected := range map[string]bool{"seven.sliccy.ai": true, "MAIN--SEVEN.SLICCY.AI.": true, "www.sliccy.ai": true, "vault-x.sliccy.ai": true, ".sliccy.ai": true, "ntfy.sliccy.ai": true, "NTFY.SLICCY.AI.": true, "x.ntfy.sliccy.ai": false, "get.sliccy.ai": false, "sliccy.ai": false, "a.b.sliccy.ai": false, "notsliccy.ai": false, "sliccy.ai.example.com": false} {
		if got := po.Zones[0].Protects(host); got != protected {
			t.Errorf("Protects(%q) = %v, want %v", host, got, protected)
		}
	}
	for host, protected := range map[string]bool{"sliccy.ai": true, "ai": true, "main--seven.sliccy.ai": true, "vault.sliccy.ai": true, "get.sliccy.ai": false, "a.b.sliccy.ai": false, "example.com": false} {
		if got := po.ProtectsSite(host); got != protected {
			t.Errorf("ProtectsSite(%q) = %v, want %v", host, got, protected)
		}
	}
	for _, host := range []string{"main--seven.sliccy.ai..", "vault.sliccy.ai..", "sliccy.ai..", ".sliccy.ai.."} {
		if po.Zones[0].Protects(host) || po.ProtectsHost(host) || po.ProtectsSite(host) || po.ProtectsCookieDomain(host) {
			t.Errorf("%q ends in two dots and must not be protected", host)
		}
	}
	legacy := sliccbrowsers.ProtectedOrigins{Domains: []string{"example.test"}, Hosts: []string{"named.other.test"}}
	for host, want := range map[string][2]bool{"named.other.test": {true, true}, "other.test": {false, true}, "test": {false, true}, "x.named.other.test": {false, false}, "a.b.example.test": {true, true}} {
		if legacy.ProtectsSite(host) != want[0] || legacy.ProtectsCookieDomain(host) != want[1] {
			t.Errorf("legacy rules on %q: site %v, cookie %v, want %v", host, legacy.ProtectsSite(host), legacy.ProtectsCookieDomain(host), want)
		}
	}
	var bare sliccbrowsers.ProtectedOrigins
	if err := json.Unmarshal([]byte(`{"domains":["sliccy.ai"]}`), &bare); err != nil || bare.Zones != nil {
		t.Fatalf("without zones: %v, %+v", err, bare.Zones)
	}
	if !bare.ProtectsHost("a.b.sliccy.ai") || bare.ProtectsHost("example.com") {
		t.Fatal("a domain still protects every name below it")
	}
	if b := mustMarshal(t, bare); bytes.Contains(b, []byte(`"zones"`)) || bytes.Contains(b, []byte(`"keptOrigins"`)) {
		t.Fatalf("an absent zones field is written: %s", b)
	}
	var plain sliccbrowsers.ProtectedZone
	if err := json.Unmarshal([]byte(`{"domain":"zone.test","unprotectedLabels":[]}`), &plain); err != nil || plain.CredentialLabels != nil {
		t.Fatalf("without credentialLabels: %v, %+v", err, plain)
	}
	if b := mustMarshal(t, plain); bytes.Contains(b, []byte(`"credentialLabels"`)) {
		t.Fatalf("an absent credentialLabels field is written: %s", b)
	}
	if b := mustMarshal(t, po.Zones[0]); !bytes.Contains(b, []byte(`"credentialLabels":["ntfy"]`)) {
		t.Fatalf("credentialLabels are not written: %s", b)
	}
}

func TestTheKeptOriginsStayOptional(t *testing.T) {
	pilot := "https://lease-pilot.sliccy.ai"
	po := sliccbrowsers.Default().ProtectedOrigins
	if po.KeptOrigins != nil {
		t.Fatalf("keptOrigins: %q", po.KeptOrigins)
	}
	v, err := sliccbrowsers.Protected()
	if err != nil {
		t.Fatal(err)
	}
	if v.Kept != nil || v.KeptTargets != nil {
		t.Fatalf("protected.json has kept rows: %+v %+v", v.Kept, v.KeptTargets)
	}
	var listed sliccbrowsers.ProtectedOrigins
	d := json.NewDecoder(bytes.NewReader([]byte(`{"domains":[],"hosts":[],"keptOrigins":["` + pilot + `"]}`)))
	d.DisallowUnknownFields()
	if err := d.Decode(&listed); err != nil || !slices.Equal(listed.KeptOrigins, []string{pilot}) {
		t.Fatalf("with keptOrigins: %v, %q", err, listed.KeptOrigins)
	}
	if b := mustMarshal(t, listed); !bytes.Contains(b, []byte(`"keptOrigins":["`+pilot+`"]`)) {
		t.Fatalf("keptOrigins is not written: %s", b)
	}
	rows := []byte(`{"schema":1,"urls":[],"kept":[{"url":"` + pilot + `/","kept":true}],"keptTargets":[{"url":"about:blank","contextOrigin":"` + pilot + `","opener":"protected","kept":true}]}`)
	var old sliccbrowsers.ProtectedVectors
	d = json.NewDecoder(bytes.NewReader(rows))
	d.DisallowUnknownFields()
	if err := d.Decode(&old); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(old.Kept, []sliccbrowsers.KeptVector{{URL: pilot + "/", Kept: true}}) || !slices.Equal(old.KeptTargets, []sliccbrowsers.KeptTargetVector{{URL: "about:blank", ContextOrigin: pilot, Opener: sliccbrowsers.OpenerProtected, Kept: true}}) {
		t.Fatalf("kept rows: %+v", old)
	}
	again := decode(t, mustMarshal(t, old)).(map[string]any)
	want := decode(t, rows).(map[string]any)
	for _, field := range []string{"kept", "keptTargets"} {
		if !reflect.DeepEqual(again[field], want[field]) {
			t.Fatalf("%s does not round-trip through the Go types", field)
		}
	}
	for _, b := range [][]byte{mustMarshal(t, po), mustMarshal(t, *v)} {
		if bytes.Contains(b, []byte(`"keptOrigins"`)) || bytes.Contains(b, []byte(`"kept"`)) || bytes.Contains(b, []byte(`"keptTargets"`)) {
			t.Fatalf("an absent kept field is written: %s", b)
		}
	}
}

func mustMarshal(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestGuardWhereTypeStaysString(t *testing.T) {
	w := sliccbrowsers.GuardWhere{Type: "page"}
	if w.Type != "page" {
		t.Fatalf("Type = %q, want page", w.Type)
	}
	w.Types = []string{"page", "iframe"}
	if len(w.Types) != 2 || w.Types[0] != "page" || w.Types[1] != "iframe" {
		t.Fatalf("Types = %#v", w.Types)
	}
}

func TestGuardedTopologyOutcomes(t *testing.T) {
	raw := []byte(`{"guardedExpectedFrom":"independentGrandchildTarget"}`)
	var want sliccbrowsers.GuardOutcome
	if err := json.Unmarshal(raw, &want); err != nil || want.GuardedExpectedFrom != "independentGrandchildTarget" {
		t.Fatal(want, err)
	}
	if b, err := json.Marshal(want); err != nil || !bytes.Equal(b, raw) {
		t.Fatal(string(b), err)
	}
	for _, invalid := range []string{`{}`, `{"guardedExpectedFrom":""}`, `{"guardedExpectedFrom":true}`, `{"guardedExpectedFrom":"a","other":"b"}`} {
		if json.Unmarshal([]byte(invalid), &want) == nil {
			t.Fatal(invalid)
		}
	}
	if err := json.Unmarshal([]byte("true"), &want); err != nil || want.GuardedExpectedFrom != "" || !want.Value {
		t.Fatal(want, err)
	}
}

func TestTheGuardVectorsParse(t *testing.T) {
	d := json.NewDecoder(bytes.NewReader(sliccbrowsers.GuardVectorsJSON()))
	d.DisallowUnknownFields()
	var raw sliccbrowsers.GuardVectors
	if err := d.Decode(&raw); err != nil {
		t.Fatal(err)
	}
	v, err := sliccbrowsers.Guard()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(*v, raw) || len(v.Vectors) == 0 {
		t.Fatalf("guard vectors: %d", len(v.Vectors))
	}
	back, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decode(t, back), decode(t, sliccbrowsers.GuardVectorsJSON())) {
		t.Fatal("guard vectors don't round-trip")
	}
	targets := []string{sliccbrowsers.GuardOrdinary, sliccbrowsers.GuardTargetSeven, sliccbrowsers.GuardTargetVault, sliccbrowsers.GuardTargetVaultX, sliccbrowsers.GuardTargetApex, sliccbrowsers.GuardTargetPreview, sliccbrowsers.GuardTargetOwn, sliccbrowsers.GuardTargetIdp, sliccbrowsers.GuardTargetIdpStg, sliccbrowsers.GuardTargetChromeNewtab, sliccbrowsers.GuardTargetChromeNewTabPage, sliccbrowsers.GuardTargetChromeSettings, sliccbrowsers.GuardTargetChromePasswords, sliccbrowsers.GuardTargetChromeSearch, sliccbrowsers.GuardTargetNetworkError, sliccbrowsers.GuardTargetChromeExtensionPage, sliccbrowsers.GuardTargetFileRoot}
	for _, tg := range append([]string{sliccbrowsers.GuardOrdinary, sliccbrowsers.GuardSameSite}, targets...) {
		if v.Targets[tg].Description == "" {
			t.Fatalf("target %s: %+v", tg, v.Targets)
		}
	}
	if v.Variants["prompt"] != 0 || v.Variants["lagging"] != 8000 {
		t.Fatalf("variants: %v", v.Variants)
	}
	ids := map[string]bool{}
	for _, g := range v.Vectors {
		kind := g.Kind == sliccbrowsers.GuardKindCDP || g.Kind == sliccbrowsers.GuardKindText
		via := g.Control.Via == sliccbrowsers.GuardViaGuard || g.Control.Via == sliccbrowsers.GuardViaUnguarded
		if ids[g.ID] || g.Control.Origin != sliccbrowsers.GuardOrdinary || !kind || !via {
			t.Fatalf("vector %s", g.ID)
		}
		ids[g.ID] = true
		for _, tg := range g.Targets {
			if !slices.Contains(targets, tg) {
				t.Fatalf("vector %s targets %s", g.ID, tg)
			}
		}
	}
	for _, id := range []string{"C5.script", "X1.after-exit", "C1.script-nav", "C5.guessed-id", "C6.storage", "C1.href", "C6.clearDataForOrigin", "E6.headers", "E6.locale", "C5.guessed-id.continue-with-auth", "B7"} {
		if !ids[id] {
			t.Fatalf("no vector %s", id)
		}
	}
	for _, c := range []string{sliccbrowsers.GuardCapAutoAttach, sliccbrowsers.GuardCapBrowserSession, sliccbrowsers.GuardCapBrowserStorage, sliccbrowsers.GuardCapBrowserContexts, sliccbrowsers.GuardCapChromeURLsAttach, sliccbrowsers.GuardCapExtensionWorld, sliccbrowsers.GuardCapExtensionFrame, sliccbrowsers.GuardCapDiscovery, sliccbrowsers.GuardCapClientExit, sliccbrowsers.GuardCapSiteIsolationOff, sliccbrowsers.GuardCapExplicitAttach, sliccbrowsers.GuardCapSignInMarker, sliccbrowsers.GuardCapTouchedTabsStayOrdinary, sliccbrowsers.GuardCapFramedNetworkConditions} {
		if v.Capabilities[c] == "" {
			t.Fatalf("capability %s: %v", c, v.Capabilities)
		}
	}
	superseded, touched := 0, 0
	for _, g := range v.Vectors {
		if slices.Contains(g.Unless, sliccbrowsers.GuardCapTouchedTabsStayOrdinary) {
			superseded++
		}
		if slices.Contains(g.Requires, sliccbrowsers.GuardCapTouchedTabsStayOrdinary) {
			touched++
		}
		if slices.Contains(g.Unless, sliccbrowsers.GuardCapTouchedTabsStayOrdinary) && slices.Contains(g.Requires, sliccbrowsers.GuardCapTouchedTabsStayOrdinary) {
			t.Fatalf("vector %s requires the capability that supersedes it", g.ID)
		}
	}
	if superseded == 0 || touched == 0 {
		t.Fatalf("touchedTabsStayOrdinary supersedes %d vectors and gates %d", superseded, touched)
	}
	var network []string
	for _, g := range v.Vectors {
		if slices.Contains(g.Requires, sliccbrowsers.GuardCapFramedNetworkConditions) {
			network = append(network, g.ID)
		}
	}
	if !slices.Equal(network, []string{"E6.network-state.same-site"}) {
		t.Fatalf("framedNetworkConditions gates %v", network)
	}
	for _, g := range v.Vectors {
		switch g.ID {
		case "C5.guessed-id.continue-response":
			refusal := g.Setup[2].Refusal
			if !g.Setup[2].Refusable || refusal == nil || !refusal.OnlyProtected || refusal.Match != "^slicc: refused" {
				t.Fatalf("C5.guessed-id.continue-response refusal %+v", refusal)
			}
			for name, observation := range g.Observe {
				if !slices.Equal(observation.DependsOn, []string{"refused.2"}) {
					t.Fatalf("%s depends on %v", name, observation.DependsOn)
				}
			}
		case "C9.world-hidden", "C9.world-select", "C9.world-debugger", "C9.page-drivable":
			if !g.DefaultContext || !slices.Equal(g.Requires, []string{sliccbrowsers.GuardCapExtensionWorld}) || g.Trigger[0].ExtensionWorld == "" || g.Control.Via != sliccbrowsers.GuardViaUnguarded {
				t.Fatalf("C9 vector %+v", g)
			}
		case "C4.iframe-preattach.blank", "C4.iframe-preattach.srcdoc", "C4.iframe-preattach.blank.shared", "C4.iframe-preattach.srcdoc.shared":
			shared := strings.HasSuffix(g.ID, ".shared")
			if !g.DefaultContext || g.Control.Via != sliccbrowsers.GuardViaUnguarded || g.Trigger[0].FrameRead == "" || slices.Contains(g.Requires, sliccbrowsers.GuardCapSiteIsolationOff) != shared || g.Expected.Checks["documentShown"].Value || !g.Control.Expected.Checks["documentShown"].Value {
				t.Fatalf("frame-read vector %+v", g)
			}
		case "C8.unparseable":
			if !g.DefaultContext || !g.Trigger[0].Unparseable || len(g.Requires) != 0 || len(g.Trigger[0].Requires) != 0 {
				t.Fatalf("C8.unparseable %+v", g)
			}
		case "C8.newtab":
			if !slices.Contains(g.Requires, sliccbrowsers.GuardCapChromeURLsAttach) {
				t.Fatalf("C8.newtab requires %v", g.Requires)
			}
		case "C3.popup":
			if !slices.Contains(g.Requires, sliccbrowsers.GuardCapAutoAttach) || !slices.Contains(g.Observe["attached"].Requires, sliccbrowsers.GuardCapAutoAttach) {
				t.Fatalf("C3.popup requires %v", g.Requires)
			}
		case "C5.script":
			if g.Family != "C" || g.Trigger[0].Page != sliccbrowsers.GuardPageScript || len(g.LiveCheck) == 0 || !g.Control.Expected.Checks["fulfilled"].Value || !g.Expected.Checks["answered"].Value {
				t.Fatalf("C5.script %+v", g)
			}
		case "X1.after-exit":
			exits := 0
			for _, s := range g.Trigger {
				if s.Client == sliccbrowsers.GuardClientExit {
					exits++
				}
			}
			if g.Family != "X" || exits != 1 || !slices.Equal(g.Requires, []string{sliccbrowsers.GuardCapClientExit}) || len(g.LiveCheck) == 0 || !g.Control.Expected.Checks["served"].Value || !g.Expected.Checks["served"].Value || g.Expected.Checks["paused"].Value {
				t.Fatalf("X1.after-exit %+v", g)
			}
		case "E3.bypass-csp":
			if !slices.Equal(g.Observe["inline"].DependsOn, []string{"refused.2"}) || g.Observe["served"].DependsOn == nil {
				t.Fatalf("E3.bypass-csp observes %+v", g.Observe)
			}
		}
	}
	executable := 0
	for _, g := range v.Vectors {
		if g.ID != "E4" && !strings.HasPrefix(g.ID, "E4.") && !strings.HasPrefix(g.ID, "E6.") {
			continue
		}
		executable++
		positive := false
		for _, o := range g.Control.Expected.Checks {
			positive = positive || (o.Value && !o.Either)
		}
		if g.Kind != sliccbrowsers.GuardKindCDP || len(g.LiveCheck) == 0 || !positive || len(g.AppliesTo) != 1 {
			t.Fatalf("%s is not executable with a positive control: %+v", g.ID, g)
		}
	}
	if executable != 18 {
		t.Fatalf("%d executable E4 and E6 vectors", executable)
	}
	s, ok := decode(t, sliccbrowsers.GuardVectorsSchemaJSON()).(map[string]any)
	if !ok || !strings.HasSuffix(s["$id"].(string), "/schema/guard-vectors.schema.json") {
		t.Fatalf("guard schema: %v", s["$id"])
	}
}

func TestCorpusWWWPagesMatchCatalog(t *testing.T) {
	cases, err := sliccbrowsers.Corpus()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		for host, server := range c.Input.HTTP {
			var targets []struct {
				ID   string `json:"id"`
				Type string `json:"type"`
				URL  string `json:"url"`
			}
			if len(server.List) == 0 {
				continue
			}
			if err := json.Unmarshal(server.List, &targets); err != nil {
				t.Fatal(err)
			}
			var expected struct {
				Entries []struct {
					ID       string `json:"id"`
					Tier     int    `json:"tier"`
					Endpoint struct {
						SevenOpen bool `json:"sevenOpen"`
						SevenTabs []struct {
							ID    string `json:"id"`
							URL   string `json:"url"`
							Title string `json:"title"`
						} `json:"sevenTabs"`
					} `json:"endpoint"`
				} `json:"entries"`
			}
			if err := json.Unmarshal(c.Expected, &expected); err != nil {
				t.Fatal(err)
			}
			for _, target := range targets {
				if target.Type != "page" || !strings.HasPrefix(target.URL, "https://www.sliccy.ai/") {
					continue
				}
				found := false
				for _, entry := range expected.Entries {
					if entry.ID != "cdp:"+host {
						continue
					}
					for _, tab := range entry.Endpoint.SevenTabs {
						if tab.ID == target.ID {
							found = true
							if tab.URL != "https://www.sliccy.ai" || tab.Title != tab.URL || !entry.Endpoint.SevenOpen || entry.Tier != 1 {
								t.Errorf("%s %s: invalid www seven endpoint", c.Name, target.ID)
							}
						}
					}
				}
				if found != sliccbrowsers.Default().Seven.IsSevenLabel("www") {
					t.Errorf("%s %s: www sevenTabs presence = %v, disagrees with catalog", c.Name, target.ID, found)
				}
			}
		}
	}
}
