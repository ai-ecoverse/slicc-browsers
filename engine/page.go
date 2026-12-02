package engine

import (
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
	OriginRead     string        `json:"originRead,omitempty"`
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
	Sealed    bool    `json:"sealed"`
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

type ReplyFacts struct {
	Method   string          `json:"method"`
	Params   json.RawMessage `json:"params,omitempty"`
	Result   json.RawMessage `json:"result"`
	Page     PageFacts       `json:"page"`
	Observed *Observation    `json:"observed,omitempty"`
}

type ReplyDecision struct {
	Result json.RawMessage `json:"result,omitempty"`
	Action string          `json:"action,omitempty"`
	Reason string          `json:"reason,omitempty"`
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

func (e *Engine) Capture(frame PageFrame) (Capture, error) {
	v, err := call[Capture](e, struct {
		Op string `json:"op"`
		PageFrame
	}{"capture", frame})
	if err != nil {
		return Blank, err
	}
	return v, nil
}

func decodePage(page PageFacts, data json.RawMessage) (PageDecision, error) {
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
		return PageDecision{}, err
	}
	if wire.Mixed == nil || wire.Frames == nil || len(wire.Frames) != len(page.Frames) {
		return PageDecision{}, errors.New("invalid engine page decision")
	}
	v := PageDecision{Mixed: *wire.Mixed, Frames: make(map[string]FrameDecision, len(page.Frames))}
	for _, f := range page.Frames {
		d := wire.Frames[f.ID]
		if d.Sealed == nil || d.Protected == nil || !validRole(d.Role) || d.Capture == "" {
			return PageDecision{}, errors.New("invalid engine frame decision")
		}
		v.Frames[f.ID] = FrameDecision{Sealed: *d.Sealed, Protected: *d.Protected, Role: d.Role, Capture: d.Capture}
	}
	return v, nil
}

func (e *Engine) Page(page PageFacts) (PageDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		PageFacts
	}{"page", page}, false, func(data json.RawMessage) (PageDecision, error) { return decodePage(page, data) })
	if err != nil {
		return PageDecision{Mixed: true}, err
	}
	return v, nil
}

func decodeReply(data json.RawMessage) (ReplyDecision, error) {
	v, err := decode[ReplyDecision](data)
	if err != nil {
		return ReplyDecision{}, err
	}
	switch {
	case len(v.Result) > 0 && v.Result[0] == '{' && v.Action == "" && v.Reason == "":
		return v, nil
	case len(v.Result) == 0 && v.Action == "refuse" && v.Reason != "":
		return v, nil
	default:
		return ReplyDecision{}, errors.New("invalid engine reply decision")
	}
}

func (e *Engine) Reply(facts ReplyFacts) (ReplyDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		ReplyFacts
	}{"reply", facts}, false, decodeReply)
	if err != nil {
		return ReplyDecision{Action: "refuse", Reason: "engine.failure"}, err
	}
	return v, nil
}
