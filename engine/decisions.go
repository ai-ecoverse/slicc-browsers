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
	Ordinary    Role = "ordinary"
)

func validRole(role Role) bool {
	switch role {
	case Seven, Slicc, Extra, Browser, Extension, File, Unparseable, Ordinary:
		return true
	}
	return false
}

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
	if !validRole(wire.Role) {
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
	SecurityOrigin string  `json:"securityOrigin,omitempty"`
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
	return classify(e, map[string]string{"op": "urlClass", "url": url})
}

func classify(e *Engine, request any) (URLClass, error) {
	v, err := callJSON(e, request, true, decode[URLClass])
	if err != nil {
		return URLClass{Protected: true, Role: Unparseable}, err
	}
	return v, nil
}

func (e *Engine) HAR(url string) (Har, error) {
	ordinary := false
	return e.HARForFrame(url, &ordinary)
}

func (e *Engine) HARForFrame(url string, ownerProtected *bool) (Har, error) {
	v, err := callJSON(e, map[string]any{"op": "har", "url": url, "ownerProtected": ownerProtected}, true, func(data json.RawMessage) (Har, error) {
		h, err := decode[Har](data)
		if err == nil && h != Include && h != Exclude {
			return Exclude, errors.New("invalid engine HAR verdict")
		}
		return h, err
	})
	if err != nil {
		return Exclude, err
	}
	return v, nil
}

func guard(e *Engine, request any) (bool, error) {
	v, err := callJSON(e, request, true, decode[bool])
	return err != nil || v, err
}

func (e *Engine) URL(url string) (bool, error) {
	return guard(e, map[string]string{"op": "url", "url": url})
}

func (e *Engine) URLReadOnly(url string) (bool, error) {
	return guard(e, map[string]any{"op": "url", "url": url, "readOnly": true})
}

func (e *Engine) ZoneHost(host string) (bool, error) {
	return guard(e, map[string]string{"op": "zoneHost", "host": host})
}

func (e *Engine) CredentialHost(url string) (bool, error) {
	v, err := callJSON(e, map[string]string{"op": "credentialHost", "url": url}, true, decode[bool])
	return err == nil && v, err
}

func (e *Engine) Inheriting(url string) (bool, error) {
	return guard(e, map[string]string{"op": "inheriting", "url": url})
}

func (e *Engine) Refusal(key string) (string, error) {
	return call[string](e, map[string]string{"op": "refusal", "key": key})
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

func (e *Engine) Frame(facts TargetFacts) (bool, error) {
	return guard(e, targetRequest{"frame", facts})
}

func (e *Engine) TargetClass(facts TargetFacts) (URLClass, error) {
	return classify(e, targetRequest{"targetClass", facts})
}

type FailedNavigation struct {
	TargetID  string `json:"targetId"`
	FrameID   string `json:"frameId"`
	LoaderID  string `json:"loaderId"`
	FailedURL string `json:"failedUrl"`
}

func (e *Engine) VerifyErrorRoot(targetID string, frame json.RawMessage, expected FailedNavigation) (bool, error) {
	return call[bool](e, map[string]any{"op": "verifyErrorRoot", "targetId": targetID, "frame": frame, "expected": expected})
}

type ReadTargetFacts struct {
	TargetFacts
	OriginRead string `json:"originRead,omitempty"`
}

func (f TargetFacts) WithOriginRead(read string) ReadTargetFacts { return ReadTargetFacts{f, read} }

func (e *Engine) Sealed(facts TargetFacts) (bool, error) {
	return e.SealedRead(facts.WithOriginRead(""))
}

func (e *Engine) SealedRead(facts ReadTargetFacts) (bool, error) {
	return guard(e, struct {
		Op string `json:"op"`
		ReadTargetFacts
	}{"sealed", facts})
}

type DocumentClass struct {
	URLClass
	Sealed bool `json:"sealed"`
}

func (d *DocumentClass) UnmarshalJSON(data []byte) error {
	var state struct {
		Sealed *bool `json:"sealed"`
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return err
	}
	if state.Sealed == nil {
		return errors.New("missing engine document seal")
	}
	c, err := decode[URLClass](data)
	if err != nil {
		return err
	}
	*d = DocumentClass{c, *state.Sealed}
	return nil
}

func documentClass(e *Engine, op string, facts ReadTargetFacts) (DocumentClass, error) {
	req := struct {
		Op string `json:"op"`
		ReadTargetFacts
	}{op, facts}
	v, err := callJSON(e, req, true, decode[DocumentClass])
	if err != nil {
		return DocumentClass{URLClass{Protected: true, Role: Unparseable}, true}, err
	}
	return v, nil
}

func (e *Engine) TargetDocumentClass(f ReadTargetFacts) (DocumentClass, error) {
	return documentClass(e, "targetClass", f)
}
func (e *Engine) FrameDocumentClass(f ReadTargetFacts) (DocumentClass, error) {
	return documentClass(e, "frameClass", f)
}

func (e *Engine) FrameClass(facts TargetFacts) (URLClass, error) {
	return classify(e, targetRequest{"frameClass", facts})
}

func (e *Engine) KeptTarget(facts TargetFacts) (bool, error) {
	return call[bool](e, targetRequest{"keptTarget", facts})
}

func (e *Engine) Unparseable(url string) (bool, error) {
	return guard(e, map[string]string{"op": "unparseable", "url": url})
}

func (e *Engine) ForeignWorld(origin string) (bool, error) {
	return guard(e, map[string]string{"op": "foreignWorld", "origin": origin})
}

func (e *Engine) ExtensionFrame(url string) (bool, error) {
	return guard(e, map[string]string{"op": "extensionFrame", "url": url})
}

func (e *Engine) CookieDomain(domain string) (bool, error) {
	return guard(e, map[string]string{"op": "cookieDomain", "domain": domain})
}

type StorageKey struct {
	Protected bool `json:"protected"`
}

func (e *Engine) StorageKeyClass(key string) (URLClass, error) {
	return classify(e, map[string]string{"op": "storageKeyClass", "key": key})
}

func (e *Engine) StorageKey(key string) (StorageKey, error) {
	request := map[string]string{"op": "storageKey", "key": key}
	v, err := callJSON(e, request, true, func(data json.RawMessage) (StorageKey, error) {
		wire, err := decode[struct {
			Protected *bool `json:"protected"`
		}](data)
		if err != nil {
			return StorageKey{}, err
		}
		if wire.Protected == nil {
			return StorageKey{}, errors.New("invalid engine storage key verdict")
		}
		return StorageKey{Protected: *wire.Protected}, nil
	})
	if err != nil {
		return StorageKey{Protected: true}, err
	}
	return v, nil
}
