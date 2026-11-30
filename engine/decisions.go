package engine

import (
	"encoding/hex"
	"encoding/json"
	"errors"
)

type Role string

const (
	Seven       Role = "seven"
	Slicc       Role = "slicc"
	Extra       Role = "extra"
	Browser     Role = "browser"
	Extension   Role = "extension"
	File        Role = "file"
	Unparseable Role = "unparseable"
	Credential  Role = "credential"
	Ordinary    Role = "ordinary"
)

type URLClass struct {
	Protected bool    `json:"protected"`
	Role      Role    `json:"role"`
	Origin    *string `json:"origin"`
}

func (v *URLClass) UnmarshalJSON(data []byte) error {
	var wire struct {
		Protected *bool           `json:"protected"`
		Role      Role            `json:"role"`
		Origin    json.RawMessage `json:"origin"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	if wire.Protected == nil || len(wire.Origin) == 0 {
		return errors.New("incomplete engine URL class")
	}
	switch wire.Role {
	case Seven, Slicc, Extra, Browser, Extension, File, Unparseable, Credential, Ordinary:
	default:
		return errors.New("invalid engine role")
	}
	v.Protected, v.Role = *wire.Protected, wire.Role
	return json.Unmarshal(wire.Origin, &v.Origin)
}

type Info struct {
	ABI           uint32 `json:"abi"`
	CatalogSchema uint32 `json:"catalogSchema"`
	Digest        string `json:"digest"`
}

type TargetFacts struct {
	URL            string  `json:"url"`
	Type           string  `json:"type,omitempty"`
	DocumentURL    string  `json:"documentURL,omitempty"`
	UnreachableURL *string `json:"unreachableURL,omitempty"`
	Navigating     bool    `json:"navigating,omitempty"`
	Previous       bool    `json:"previous,omitempty"`
	Opener         string  `json:"opener,omitempty"`
	ContextOrigin  string  `json:"contextOrigin,omitempty"`
}

type Har string

const (
	Include Har = "include"
	Exclude Har = "exclude"
)

func (e *Engine) Info() (Info, error) {
	v, err := call[Info](e, map[string]string{"op": "info"})
	if err == nil {
		digest, bad := hex.DecodeString(v.Digest)
		if bad != nil || len(digest) != 8 || v.ABI != ABI || v.CatalogSchema == 0 {
			err = errors.New("invalid engine info")
		}
	}
	return v, err
}

func (e *Engine) URLClass(url string) (URLClass, error) {
	v, err := call[URLClass](e, map[string]string{"op": "urlClass", "url": url})
	if err != nil {
		return URLClass{Protected: true, Role: Unparseable}, err
	}
	return v, nil
}

func (e *Engine) HAR(url string) (Har, error) {
	v, err := call[Har](e, map[string]string{"op": "har", "url": url})
	if err == nil && v != Include && v != Exclude {
		err = errors.New("invalid engine HAR verdict")
	}
	if err != nil {
		return Exclude, err
	}
	return v, nil
}

func guard(e *Engine, request any) (bool, error) {
	v, err := call[bool](e, request)
	return err != nil || v, err
}

func (e *Engine) URL(url string) (bool, error) {
	return guard(e, map[string]string{"op": "url", "url": url})
}

func (e *Engine) URLReadOnly(url string) (bool, error) {
	return guard(e, map[string]any{"op": "url", "url": url, "readOnly": true})
}

func (e *Engine) Kept(url string) (bool, error) {
	return call[bool](e, map[string]string{"op": "kept", "url": url})
}

type targetRequest struct {
	Op string `json:"op"`
	TargetFacts
}

func (e *Engine) Target(facts TargetFacts) (bool, error) {
	return guard(e, targetRequest{"target", facts})
}

func (e *Engine) KeptTarget(facts TargetFacts) (bool, error) {
	return call[bool](e, targetRequest{"keptTarget", facts})
}

func (e *Engine) Unparseable(url string) (bool, error) {
	return guard(e, map[string]string{"op": "unparseable", "url": url})
}

func (e *Engine) ExtensionFrame(url string) (bool, error) {
	return guard(e, map[string]string{"op": "extensionFrame", "url": url})
}

func (e *Engine) CookieDomain(domain string) (bool, error) {
	return guard(e, map[string]string{"op": "cookieDomain", "domain": domain})
}

func (e *Engine) StorageKey(key string) (bool, error) {
	return guard(e, map[string]string{"op": "storageKey", "key": key})
}

func (e *Engine) CredentialURL(url string) (bool, error) {
	return guard(e, map[string]string{"op": "credentialUrl", "url": url})
}

func (e *Engine) CredentialCookieDomain(domain string) (bool, error) {
	return guard(e, map[string]string{"op": "credentialCookieDomain", "domain": domain})
}

func (e *Engine) CredentialTopLevelSite(url string) (bool, error) {
	return guard(e, map[string]string{"op": "credentialTopLevelSite", "url": url})
}

func (e *Engine) CredentialStorageKey(key string) (bool, error) {
	return guard(e, map[string]string{"op": "credentialStorageKey", "key": key})
}

func (e *Engine) CredentialHosts() ([]string, error) {
	return call[[]string](e, map[string]string{"op": "credentialHosts"})
}

func (e *Engine) CredentialRefusal() (string, error) {
	v, err := call[string](e, map[string]string{"op": "credentialRefusal"})
	if err != nil {
		return "slicc: refused: guard engine unavailable", err
	}
	return v, nil
}
