package engine

import (
	"encoding/json"
	"errors"
)

type Viewport struct {
	OffsetX           *float64 `json:"offsetX,omitempty"`
	OffsetY           *float64 `json:"offsetY,omitempty"`
	Width             float64  `json:"width"`
	Height            float64  `json:"height"`
	DeviceScaleFactor float64  `json:"deviceScaleFactor"`
	PageScaleFactor   *float64 `json:"pageScaleFactor,omitempty"`
	OffsetTop         *float64 `json:"offsetTop,omitempty"`
	ScrollOffsetX     *float64 `json:"scrollOffsetX,omitempty"`
	ScrollOffsetY     *float64 `json:"scrollOffsetY,omitempty"`
}

type DocumentEvidence struct {
	FrameID    string  `json:"frameId"`
	LoaderID   string  `json:"loaderId"`
	Protected  bool    `json:"protected"`
	Source     string  `json:"source"`
	Generation *uint64 `json:"generation,omitempty"`
	Origin     string  `json:"origin,omitempty"`
}

type MeasuredFrame struct {
	ReadPageFrame
	InitialDocument bool   `json:"initialDocument,omitempty"`
	DocumentBox     *Rect  `json:"documentBox,omitempty"`
	TargetID        string `json:"targetId,omitempty"`
}

type MeasuredPage struct {
	Evidence            []DocumentEvidence `json:"evidence,omitempty"`
	ProtectedGeneration *uint64            `json:"protectedGeneration,omitempty"`
	Frames              []MeasuredFrame    `json:"frames"`
	Revision            string             `json:"revision,omitempty"`
	Viewport            *Viewport          `json:"viewport,omitempty"`
}

func (e *Engine) PageMeasured(page MeasuredPage) (DocumentPageDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		MeasuredPage
	}{"page", page}, false, func(data json.RawMessage) (DocumentPageDecision, error) {
		read := ReadPageFacts{Frames: make([]ReadPageFrame, len(page.Frames))}
		for i, f := range page.Frames {
			read.Frames[i] = f.ReadPageFrame
		}
		return decodePage(read, data)
	})
	if err != nil {
		return DocumentPageDecision{Mixed: true}, err
	}
	return v, nil
}

type MeasuredReply struct {
	BackendError       json.RawMessage `json:"backendError,omitempty"`
	ObservedGeneration *uint64         `json:"observedGeneration,omitempty"`
	Method             string          `json:"method"`
	Params             json.RawMessage `json:"params,omitempty"`
	Result             json.RawMessage `json:"result"`
	Page               MeasuredPage    `json:"page"`
	Observed           *Observation    `json:"observed,omitempty"`
	Addressed          json.RawMessage `json:"addressed,omitempty"`
}

func (e *Engine) ReplyMeasured(facts MeasuredReply) (ReplyDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		MeasuredReply
	}{"reply", facts}, false, func(data json.RawMessage) (ReplyDecision, error) { return decodeReplyFor(data, facts.BackendError) })
	if err != nil {
		return ReplyDecision{Action: "refuse", Reason: "engine.failure"}, err
	}
	return v, nil
}

type DispatchFacts struct {
	Method    string          `json:"method"`
	Params    json.RawMessage `json:"params"`
	Page      MeasuredPage    `json:"page"`
	Addressed json.RawMessage `json:"addressed,omitempty"`
	Context   json.RawMessage `json:"context,omitempty"`
}

type CommandDecision struct {
	Action      string `json:"action"`
	Reason      string `json:"reason,omitempty"`
	ReplyFilter string `json:"replyFilter,omitempty"`
}

type EventDecision struct {
	Action string          `json:"action"`
	Params json.RawMessage `json:"params,omitempty"`
}

type dispatchRequest struct {
	Op string `json:"op"`
	DispatchFacts
}

func decodeCommand(data json.RawMessage) (CommandDecision, error) {
	v, err := decode[CommandDecision](data)
	if err != nil {
		return CommandDecision{}, err
	}
	if v.Action == "allow" && v.Reason == "" || v.Action == "refuse" && v.Reason != "" && v.ReplyFilter == "" {
		return v, nil
	}
	return CommandDecision{}, errors.New("invalid engine command decision")
}

func (e *Engine) Command(f DispatchFacts) (CommandDecision, error) {
	v, err := callJSON(e, dispatchRequest{"command", f}, false, decodeCommand)
	if err != nil {
		return CommandDecision{Action: "refuse", Reason: "engine.failure"}, err
	}
	return v, nil
}

func decodeEvent(data json.RawMessage) (EventDecision, error) {
	v, err := decode[EventDecision](data)
	if err != nil {
		return EventDecision{}, err
	}
	switch v.Action {
	case "pass", "internal", "drop":
		if len(v.Params) == 0 {
			return v, nil
		}
	case "rewrite":
		if len(v.Params) > 0 && v.Params[0] == '{' {
			return v, nil
		}
	}
	return EventDecision{}, errors.New("invalid engine event decision")
}

func (e *Engine) ProjectSealedPayload(method string, params json.RawMessage) (json.RawMessage, error) {
	v, err := callJSON(e, map[string]any{"op": "projectSealedPayload", "method": method, "params": params}, false, decodeEvent)
	return v.Params, err
}

func (e *Engine) Event(f DispatchFacts) (EventDecision, error) {
	v, err := callJSON(e, dispatchRequest{"event", f}, false, decodeEvent)
	if err != nil {
		return EventDecision{Action: "drop"}, err
	}
	return v, nil
}
