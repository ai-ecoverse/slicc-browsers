package sliccbrowsers

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

//go:embed protected.json
var protectedJSON []byte

//go:embed schema/protected.schema.json
var protectedSchemaJSON []byte

const (
	OpenerProtected   = "protected"
	OpenerUnprotected = "unprotected"
	OpenerUnknown     = "unknown"
)

type ErrorPageRule struct {
	URL    string `json:"url"`
	Target string `json:"target"`
	Redact string `json:"redact"`
}

type ExtensionWorldRule struct {
	Schemes []string `json:"schemes"`
}

type ExtensionFrameRule struct {
	Schemes        []string `json:"schemes"`
	WhenShown      []string `json:"whenShown"`
	WhilePresent   []string `json:"whilePresent"`
	ShownRefusal   string   `json:"shownRefusal"`
	PresentRefusal string   `json:"presentRefusal"`
}

type ProtectedOrigins struct {
	ErrorPage            ErrorPageRule         `json:"errorPage"`
	Domains              []string              `json:"domains"`
	Hosts                []string              `json:"hosts"`
	KeptOrigins          []string              `json:"keptOrigins,omitempty"`
	Zones                []ProtectedZone       `json:"zones,omitempty"`
	Schemes              []string              `json:"schemes"`
	InnerSchemes         []string              `json:"innerSchemes"`
	AnySchemes           []string              `json:"anySchemes"`
	ProtectedSchemes     []string              `json:"protectedSchemes"`
	SchemeExceptions     []string              `json:"schemeExceptions"`
	AboutScheme          string                `json:"aboutScheme"`
	TargetTypes          []string              `json:"targetTypes"`
	Inheriting           []string              `json:"inheriting"`
	Unparseable          string                `json:"unparseable"`
	UnparseableRefusal   string                `json:"unparseableRefusal"`
	ExtensionWorlds      *ExtensionWorldRule   `json:"extensionWorlds,omitempty"`
	ExtensionFrames      ExtensionFrameRule    `json:"extensionFrames"`
	Refusal              string                `json:"refusal"`
	SealedAllowed        []string              `json:"sealedAllowed,omitempty"`
	SealedContent        []string              `json:"sealedContent,omitempty"`
	SealedEvents         []string              `json:"sealedEvents,omitempty"`
	SealedPreloadSources []string              `json:"sealedPreloadSources,omitempty"`
	DocumentLock         *DocumentLockRule     `json:"documentLock,omitempty"`
	ClientStartupScripts *ClientStartupScripts `json:"clientStartupScripts,omitempty"`
	Coverage             *Coverage             `json:"coverage,omitempty"`
}

type ClientStartupScripts struct {
	Methods              []string          `json:"methods"`
	Ordinary             string            `json:"ordinary"`
	Install              map[string]string `json:"install"`
	Binding              string            `json:"binding"`
	ReservedBindingNames []string          `json:"reservedBindingNames,omitempty"`
	Identifier           string            `json:"identifier"`
	PrivateScripts       string            `json:"privateScripts"`
}

type Coverage struct {
	Methods          []string          `json:"methods"`
	PauseSuppression map[string]bool   `json:"pauseSuppression"`
	Projection       map[string]string `json:"projection"`
	Withhold         []string          `json:"withhold"`
}

type DocumentLockRule struct {
	Commands           string   `json:"commands"`
	WithholdEvents     string   `json:"withholdEvents"`
	ProjectedTreeReads []string `json:"projectedTreeReads,omitempty"`
}

type ProtectedZone struct {
	Domain            string   `json:"domain"`
	UnprotectedLabels []string `json:"unprotectedLabels"`
	CredentialLabels  []string `json:"credentialLabels,omitempty"`
}

func normalHost(host string) string {
	return strings.TrimSuffix(strings.ToLower(host), ".")
}

func under(host, domain string) bool {
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func (z ProtectedZone) protects(h string) bool {
	label, ok := strings.CutSuffix(h, "."+z.Domain)
	return ok && !strings.Contains(label, ".") && !slices.Contains(z.UnprotectedLabels, label)
}

func (z ProtectedZone) Protects(host string) bool {
	return z.protects(normalHost(host))
}

func (p *ProtectedOrigins) protectsHost(h string) bool {
	if slices.Contains(p.Hosts, h) {
		return true
	}
	for _, d := range p.Domains {
		if under(h, d) {
			return true
		}
	}
	for _, z := range p.Zones {
		if z.protects(h) {
			return true
		}
	}
	return false
}

func (p *ProtectedOrigins) zoneAncestor(h string) bool {
	for _, z := range p.Zones {
		if under(z.Domain, h) {
			return true
		}
	}
	return false
}

func (p *ProtectedOrigins) ProtectsHost(host string) bool {
	return p.protectsHost(normalHost(host))
}

func (p *ProtectedOrigins) ProtectsSite(host string) bool {
	h := normalHost(host)
	return p.protectsHost(h) || p.zoneAncestor(h)
}

func (p *ProtectedOrigins) ProtectsCookieDomain(domain string, extraHosts ...string) bool {
	d := normalHost(strings.TrimPrefix(strings.ToLower(domain), "."))
	if d == "" {
		return false
	}
	if p.protectsHost(d) || p.zoneAncestor(d) {
		return true
	}
	for _, h := range slices.Concat(p.Domains, p.Hosts, extraHosts) {
		if under(normalHost(h), d) {
			return true
		}
	}
	return false
}

type ProtectedVectors struct {
	ErrorPage          ErrorPageRule          `json:"errorPage"`
	Unparseable        string                 `json:"unparseable"`
	UnparseableRefusal string                 `json:"unparseableRefusal"`
	Schema             int                    `json:"schema"`
	Origins            []string               `json:"origins"`
	URLs               []URLVector            `json:"urls"`
	Frames             []TargetVector         `json:"frames,omitempty"`
	Targets            []TargetVector         `json:"targets"`
	ZoneHosts          []ZoneHostVector       `json:"zoneHosts,omitempty"`
	CredentialHosts    []CredentialHostVector `json:"credentialHosts,omitempty"`
	ForeignWorlds      []ForeignWorldVector   `json:"foreignWorlds,omitempty"`
	InheritingURLs     []InheritingURLVector  `json:"inheritingUrls,omitempty"`
	CookieDomains      []CookieVector         `json:"cookieDomains"`
	StorageKeys        []KeyVector            `json:"storageKeys"`
	Kept               []KeptVector           `json:"kept,omitempty"`
	KeptTargets        []KeptTargetVector     `json:"keptTargets,omitempty"`
}

type ConfigErrorVector struct {
	ExtraOrigins []string `json:"extraOrigins"`
	Error        string   `json:"error"`
}

type ProtectedVectorsWithConfigErrors struct {
	ProtectedVectors
	ConfigErrors []ConfigErrorVector `json:"configErrors,omitempty"`
}

type URLVector struct {
	Unparseable bool   `json:"unparseable,omitempty"`
	ReadOnly    *bool  `json:"readOnly,omitempty"`
	Note        string `json:"note,omitempty"`
	URL         string `json:"url"`
	Protected   bool   `json:"protected"`
}

type ZoneHostVector struct {
	Host      string `json:"host"`
	Protected bool   `json:"protected"`
}

type CredentialHostVector struct {
	URL        string `json:"url"`
	Credential bool   `json:"credential"`
}

type ForeignWorldVector struct {
	Origin         string `json:"origin"`
	Foreign        bool   `json:"foreign"`
	ExtensionFrame bool   `json:"extensionFrame"`
}

type InheritingURLVector struct {
	URL        string `json:"url"`
	Inheriting bool   `json:"inheriting"`
}

type TargetVector struct {
	Role           string  `json:"role,omitempty"`
	SecurityOrigin string  `json:"securityOrigin,omitempty"`
	DocumentURL    string  `json:"documentURL,omitempty"`
	UnreachableURL string  `json:"unreachableURL,omitempty"`
	Navigating     bool    `json:"navigating,omitempty"`
	URL            string  `json:"url"`
	Type           string  `json:"type,omitempty"`
	Previous       bool    `json:"previous,omitempty"`
	Opener         string  `json:"opener,omitempty"`
	ContextOrigin  string  `json:"contextOrigin,omitempty"`
	Protected      bool    `json:"protected"`
	OriginRead     string  `json:"originRead,omitempty"`
	Sealed         *bool   `json:"sealed,omitempty"`
	Origin         *string `json:"origin,omitempty"`
}

type KeptVector struct {
	URL  string `json:"url"`
	Kept bool   `json:"kept"`
}

type KeptTargetVector struct {
	URL           string `json:"url"`
	ContextOrigin string `json:"contextOrigin,omitempty"`
	Previous      bool   `json:"previous,omitempty"`
	Opener        string `json:"opener,omitempty"`
	Kept          bool   `json:"kept"`
}

type CookieVector struct {
	Domain    string `json:"domain"`
	Protected bool   `json:"protected"`
}

type KeyVector struct {
	Role      string `json:"role,omitempty"`
	Note      string `json:"note,omitempty"`
	Key       string `json:"key"`
	Protected bool   `json:"protected"`
}

func ProtectedJSON() []byte {
	return bytes.Clone(protectedJSON)
}

func ProtectedSchemaJSON() []byte {
	return bytes.Clone(protectedSchemaJSON)
}

func Protected() (*ProtectedVectors, error) {
	var v ProtectedVectors
	if err := json.Unmarshal(protectedJSON, &v); err != nil {
		return nil, fmt.Errorf("slicc-browsers protected vectors: %w", err)
	}
	if v.Schema != Schema {
		return nil, fmt.Errorf("slicc-browsers protected vectors: schema %d, want %d", v.Schema, Schema)
	}
	return &v, nil
}
