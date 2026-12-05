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
	InitialDocument bool  `json:"initialDocument,omitempty"`
	DocumentBox     *Rect `json:"documentBox,omitempty"`
}

type MappedFrame struct {
	MeasuredFrame
	TargetID *string `json:"targetId,omitempty"`
}

func (f *MappedFrame) UnmarshalJSON(data []byte) error {
	var wire struct {
		MeasuredFrame
		TargetID json.RawMessage `json:"targetId"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	id, err := optionalFact[string](wire.TargetID)
	if err != nil {
		return err
	}
	*f = MappedFrame{wire.MeasuredFrame, id}
	return nil
}

type pageEnvelope[F any] struct {
	Evidence            []DocumentEvidence `json:"evidence,omitempty"`
	ProtectedGeneration *uint64            `json:"protectedGeneration,omitempty"`
	Frames              []F                `json:"frames"`
	Revision            string             `json:"revision,omitempty"`
	Viewport            *Viewport          `json:"viewport,omitempty"`
}

type MeasuredPage struct {
	Evidence            []DocumentEvidence `json:"evidence,omitempty"`
	ProtectedGeneration *uint64            `json:"protectedGeneration,omitempty"`
	Frames              []MeasuredFrame    `json:"frames"`
	Revision            string             `json:"revision,omitempty"`
	Viewport            *Viewport          `json:"viewport,omitempty"`
}
type MappedPage pageEnvelope[MappedFrame]

func (p MeasuredFrame) readFrame() ReadPageFrame { return p.ReadPageFrame }

func (e *Engine) PageMeasured(page MeasuredPage) (DocumentPageDecision, error) {
	return pageDecision(e, pageEnvelope[MeasuredFrame](page))
}
func (e *Engine) PageMapped(page MappedPage) (DocumentPageDecision, error) {
	return pageDecision(e, pageEnvelope[MappedFrame](page))
}
func pageDecision[F interface{ readFrame() ReadPageFrame }](e *Engine, page pageEnvelope[F]) (DocumentPageDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		pageEnvelope[F]
	}{"page", page}, false, func(data json.RawMessage) (DocumentPageDecision, error) {
		read := ReadPageFacts{Frames: make([]ReadPageFrame, len(page.Frames))}
		for i, f := range page.Frames {
			read.Frames[i] = f.readFrame()
		}
		return decodePage(read, data)
	})
	if err != nil {
		return DocumentPageDecision{Mixed: true}, err
	}
	return v, nil
}

type replyEnvelope[P, O any] struct {
	BackendError       json.RawMessage `json:"backendError,omitempty"`
	ObservedGeneration *uint64         `json:"observedGeneration,omitempty"`
	Method             string          `json:"method"`
	Params             json.RawMessage `json:"params,omitempty"`
	Result             json.RawMessage `json:"result"`
	Page               P               `json:"page"`
	Observed           *O              `json:"observed,omitempty"`
	Addressed          json.RawMessage `json:"addressed,omitempty"`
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
type MappedReply replyEnvelope[MappedPage, MappedObservation]
type IntervalReply MappedReply

func (f *MappedReply) UnmarshalJSON(data []byte) error {
	var wire replyEnvelope[MappedPage, MappedObservation]
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	*f = MappedReply(wire)
	return nil
}

func (f IntervalReply) mapped() (MappedReply, error) {
	if f.Observed == nil || f.Observed.FailedChild == nil {
		return MappedReply{}, errors.New("missing interval observation")
	}
	return MappedReply(f), nil
}

func (f *IntervalReply) UnmarshalJSON(data []byte) error {
	var mapped MappedReply
	if err := json.Unmarshal(data, &mapped); err != nil {
		return err
	}
	interval := IntervalReply(mapped)
	if _, err := interval.mapped(); err != nil {
		return err
	}
	*f = interval
	return nil
}

func (f IntervalReply) MarshalJSON() ([]byte, error) {
	mapped, err := f.mapped()
	if err != nil {
		return nil, err
	}
	return json.Marshal(mapped)
}

func (e *Engine) ReplyMeasured(facts MeasuredReply) (ReplyDecision, error) {
	return measuredReply(e, replyEnvelope[MeasuredPage, Observation](facts))
}
func (e *Engine) ReplyMapped(facts MappedReply) (ReplyDecision, error) {
	return measuredReply(e, replyEnvelope[MappedPage, MappedObservation](facts))
}
func (e *Engine) ReplyInterval(facts IntervalReply) (ReplyDecision, error) {
	mapped, err := facts.mapped()
	if err != nil {
		return ReplyDecision{Action: "refuse", Reason: "engine.failure"}, err
	}
	return e.ReplyMapped(mapped)
}
func measuredReply[P, O any](e *Engine, facts replyEnvelope[P, O]) (ReplyDecision, error) {
	v, err := callJSON(e, struct {
		Op string `json:"op"`
		replyEnvelope[P, O]
	}{"reply", facts}, false, func(data json.RawMessage) (ReplyDecision, error) { return decodeReplyFor(data, facts.BackendError) })
	if err != nil {
		return ReplyDecision{Action: "refuse", Reason: "engine.failure"}, err
	}
	return v, nil
}

type dispatchEnvelope[P any] struct {
	Method    string          `json:"method"`
	Params    json.RawMessage `json:"params"`
	Page      P               `json:"page"`
	Addressed json.RawMessage `json:"addressed,omitempty"`
	Context   json.RawMessage `json:"context,omitempty"`
}

type DispatchFacts struct {
	Method    string          `json:"method"`
	Params    json.RawMessage `json:"params"`
	Page      MeasuredPage    `json:"page"`
	Addressed json.RawMessage `json:"addressed,omitempty"`
	Context   json.RawMessage `json:"context,omitempty"`
}
type MappedDispatchFacts dispatchEnvelope[MappedPage]

type CommandDecision struct {
	Action      string `json:"action"`
	Reason      string `json:"reason,omitempty"`
	ReplyFilter string `json:"replyFilter,omitempty"`
}

type EventDecision struct {
	Action string          `json:"action"`
	Params json.RawMessage `json:"params,omitempty"`
}

type dispatchRequest[P any] struct {
	Op string `json:"op"`
	dispatchEnvelope[P]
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
	return command(e, dispatchEnvelope[MeasuredPage](f))
}
func (e *Engine) CommandMapped(f MappedDispatchFacts) (CommandDecision, error) {
	return command(e, dispatchEnvelope[MappedPage](f))
}
func command[P any](e *Engine, f dispatchEnvelope[P]) (CommandDecision, error) {
	v, err := callJSON(e, dispatchRequest[P]{"command", f}, false, decodeCommand)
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
	return event(e, dispatchEnvelope[MeasuredPage](f))
}
func (e *Engine) EventMapped(f MappedDispatchFacts) (EventDecision, error) {
	return event(e, dispatchEnvelope[MappedPage](f))
}
func event[P any](e *Engine, f dispatchEnvelope[P]) (EventDecision, error) {
	v, err := callJSON(e, dispatchRequest[P]{"event", f}, false, decodeEvent)
	if err != nil {
		return EventDecision{Action: "drop"}, err
	}
	return v, nil
}
