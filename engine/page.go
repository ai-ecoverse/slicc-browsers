package engine

import (
	"bytes"
	"encoding/json"
	"errors"
)

type Capture string

const (
	Allow Capture = "allow"
	Blank Capture = "blank"
)

type Rect struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type FrameContext struct {
	FrameID  string `json:"frameId"`
	LoaderID string `json:"loaderId"`
	Origin   string `json:"origin"`
}

type PageFrame struct {
	DefaultContext *FrameContext `json:"defaultContext,omitempty"`
	ID             string        `json:"id,omitempty"`
	ParentID       string        `json:"parentId,omitempty"`
	LoaderID       string        `json:"loaderId,omitempty"`
	URL            string        `json:"url,omitempty"`
	SecurityOrigin string        `json:"securityOrigin,omitempty"`
	UnreachableURL string        `json:"unreachableUrl,omitempty"`
	Type           string        `json:"type,omitempty"`
	Shown          *bool         `json:"shown,omitempty"`
	Box            *Rect         `json:"box,omitempty"`
}

type PageFacts struct {
	Frames   []PageFrame `json:"frames"`
	Revision string      `json:"revision,omitempty"`
}

type FrameDecision struct {
	Protected bool    `json:"protected"`
	Role      Role    `json:"role"`
	Capture   Capture `json:"capture"`
}

type PageDecision struct {
	Mixed  bool                     `json:"mixed"`
	Frames map[string]FrameDecision `json:"frames"`
}

type Observation struct {
	Revision string `json:"revision"`
	Mixed    bool   `json:"mixed"`
}

type MappedObservation struct {
	Observation
	FailedChild *bool `json:"failedChild,omitempty"`
}

func optionalFact[T any](raw json.RawMessage) (*T, error) {
	if raw == nil {
		return nil, nil
	}
	var value *T
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	if value == nil {
		return nil, errors.New("null is not a measured fact")
	}
	return value, nil
}

func (o *MappedObservation) UnmarshalJSON(data []byte) error {
	var wire struct {
		Revision    *string         `json:"revision"`
		Mixed       *bool           `json:"mixed"`
		FailedChild json.RawMessage `json:"failedChild"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	if wire.Revision == nil || wire.Mixed == nil {
		return errors.New("missing observation revision or mixed state")
	}
	bit, err := optionalFact[bool](wire.FailedChild)
	if err != nil {
		return err
	}
	*o = MappedObservation{Observation{*wire.Revision, *wire.Mixed}, bit}
	return nil
}

type ReplyFacts struct {
	Method   string          `json:"method"`
	Params   json.RawMessage `json:"params,omitempty"`
	Result   json.RawMessage `json:"result"`
	Page     PageFacts       `json:"page"`
	Observed *Observation    `json:"observed,omitempty"`
}

type ReplyDecision struct {
	BackendError json.RawMessage `json:"backendError,omitempty"`
	Result       json.RawMessage `json:"result,omitempty"`
	Action       string          `json:"action,omitempty"`
	Reason       string          `json:"reason,omitempty"`
}

func (v *Capture) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	if Capture(s) != Allow && Capture(s) != Blank {
		return errors.New("invalid engine capture decision")
	}
	*v = Capture(s)
	return nil
}

type ReadPageFrame struct {
	PageFrame
	OriginRead string `json:"originRead,omitempty"`
}

func (f PageFrame) WithOriginRead(read string) ReadPageFrame { return ReadPageFrame{f, read} }

type ReadPageFacts struct {
	Frames   []ReadPageFrame `json:"frames"`
	Revision string          `json:"revision,omitempty"`
}

func (p PageFacts) withReads() ReadPageFacts {
	f := make([]ReadPageFrame, len(p.Frames))
	for i, v := range p.Frames {
		f[i] = v.WithOriginRead("")
	}
	return ReadPageFacts{f, p.Revision}
}

type DocumentFrameDecision struct {
	FrameDecision
	Sealed bool `json:"sealed"`
}
type DocumentPageDecision struct {
	Mixed  bool                             `json:"mixed"`
	Frames map[string]DocumentFrameDecision `json:"frames"`
}

func (e *Engine) Capture(frame PageFrame) (Capture, error) {
	return e.CaptureRead(frame.WithOriginRead(""))
}
func (e *Engine) CaptureRead(frame ReadPageFrame) (Capture, error) {
	v, err := call[Capture](e, struct {
		Op string `json:"op"`
		ReadPageFrame
	}{"capture", frame})
	if err != nil {
		return Blank, err
	}
	return v, nil
}

func decodePage(page ReadPageFacts, data json.RawMessage) (DocumentPageDecision, error) {
	var wire struct {
		Mixed  *bool `json:"mixed"`
		Frames map[string]struct {
			Sealed    *bool   `json:"sealed"`
			Protected *bool   `json:"protected"`
			Role      Role    `json:"role"`
			Capture   Capture `json:"capture"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return DocumentPageDecision{}, err
	}
	if wire.Mixed == nil || wire.Frames == nil || len(wire.Frames) != len(page.Frames) {
		return DocumentPageDecision{}, errors.New("invalid engine page decision")
	}
	v := DocumentPageDecision{Mixed: *wire.Mixed, Frames: make(map[string]DocumentFrameDecision, len(page.Frames))}
	for _, f := range page.Frames {
		d := wire.Frames[f.ID]
		if d.Sealed == nil || d.Protected == nil || !validRole(d.Role) || d.Capture == "" {
			return DocumentPageDecision{}, errors.New("invalid engine frame decision")
		}
		v.Frames[f.ID] = DocumentFrameDecision{FrameDecision{Protected: *d.Protected, Role: d.Role, Capture: d.Capture}, *d.Sealed}
	}
	return v, nil
}

func (e *Engine) Page(page PageFacts) (PageDecision, error) {
	v, err := e.PageRead(page.withReads())
	if err != nil {
		return PageDecision{Mixed: true}, err
	}
	out := PageDecision{v.Mixed, make(map[string]FrameDecision, len(v.Frames))}
	for id, f := range v.Frames {
		out.Frames[id] = f.FrameDecision
	}
	return out, nil
}
func (e *Engine) PageRead(page ReadPageFacts) (DocumentPageDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		ReadPageFacts
	}{"page", page}, false, func(data json.RawMessage) (DocumentPageDecision, error) { return decodePage(page, data) })
	if err != nil {
		return DocumentPageDecision{Mixed: true}, err
	}
	return v, nil
}

func decodeReplyFor(data, requestedError json.RawMessage) (ReplyDecision, error) {
	input := bytes.TrimSpace(requestedError)
	v, err := decode[ReplyDecision](data)
	if err != nil {
		return ReplyDecision{}, err
	}
	switch {
	case len(input) > 0 && input[0] == '{' && len(v.BackendError) > 0 && v.BackendError[0] == '{' && len(v.Result) == 0 && v.Action == "" && v.Reason == "":
		return v, nil
	case (len(input) == 0 || bytes.Equal(input, []byte("null"))) && len(v.BackendError) == 0 && len(v.Result) > 0 && v.Result[0] == '{' && v.Action == "" && v.Reason == "":
		return v, nil
	case len(v.BackendError) == 0 && len(v.Result) == 0 && v.Action == "refuse" && v.Reason != "":
		return v, nil
	default:
		return ReplyDecision{}, errors.New("invalid engine reply decision")
	}
}

func decodeReply(data json.RawMessage) (ReplyDecision, error) {
	return decodeReplyFor(data, nil)
}

type ReadReplyFacts struct {
	Method   string          `json:"method"`
	Params   json.RawMessage `json:"params,omitempty"`
	Result   json.RawMessage `json:"result"`
	Page     ReadPageFacts   `json:"page"`
	Observed *Observation    `json:"observed,omitempty"`
}

func (e *Engine) Reply(f ReplyFacts) (ReplyDecision, error) {
	return e.ReplyRead(ReadReplyFacts{f.Method, f.Params, f.Result, f.Page.withReads(), f.Observed})
}
func (e *Engine) ReplyRead(facts ReadReplyFacts) (ReplyDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		ReadReplyFacts
	}{"reply", facts}, false, decodeReply)
	if err != nil {
		return ReplyDecision{Action: "refuse", Reason: "engine.failure"}, err
	}
	return v, nil
}
