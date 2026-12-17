package integration

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	browsers "github.com/ai-ecoverse/slicc-browsers"
	"github.com/ai-ecoverse/slicc-browsers/engine"
	"github.com/tetratelabs/wazero"
)

func TestMixedPageVectors(t *testing.T) {
	var v struct {
		CommandMatrix struct {
			Methods []string
			Routes  []struct{ Page, Addressed string }
			Expect  engine.CommandDecision
		}
		ErrorRoots []struct {
			Expected engine.FailedNavigation
			Rows     []struct {
				ID, TargetID string
				Frame        json.RawMessage
				Verified     bool
			}
		}
		InvalidPages []struct {
			ID, Error string
			Page      engine.MeasuredPage
		}
		Proofs map[string]json.RawMessage
		Pages  map[string]json.RawMessage
		Rows   []struct {
			ID, Op, Page, Method, Addressed, Context string
			URL                                      string
			OwnerProtected                           *bool
			Frame                                    engine.ReadPageFrame
			Observed                                 *engine.Observation
			ObservedGeneration                       *uint64
			Params, Result, BackendError             json.RawMessage
			Expect                                   any
		}
	}
	if !json.Valid(browsers.EngineVectorsSchemaJSON()) {
		t.Fatal("invalid engine vector schema")
	}
	if err := json.Unmarshal(browsers.EngineVectorsJSON(), &v); err != nil {
		t.Fatal(err)
	}
	for _, cfg := range []engine.Config{{}, {RuntimeConfig: wazero.NewRuntimeConfigInterpreter()}} {
		e := engine.New(cfg)
		for _, route := range v.CommandMatrix.Routes {
			var page engine.MeasuredPage
			if err := json.Unmarshal(v.Pages[route.Page], &page); err != nil {
				t.Fatal(err)
			}
			for _, method := range v.CommandMatrix.Methods {
				got, err := e.Command(engine.DispatchFacts{Method: method, Params: json.RawMessage("{}"), Page: page, Addressed: v.Proofs[route.Addressed]})
				if err != nil || got != v.CommandMatrix.Expect {
					t.Fatalf("%s on %+v: %+v %v", method, route, got, err)
				}
			}
		}
		for _, g := range v.ErrorRoots {
			for _, r := range g.Rows {
				got, err := e.VerifyErrorRoot(r.TargetID, r.Frame, g.Expected)
				if err != nil || got != r.Verified {
					t.Fatalf("%s: verified=%v, err=%v", r.ID, got, err)
				}
			}
		}
		for _, r := range v.InvalidPages {
			t.Run(r.ID, func(t *testing.T) {
				got, err := e.PageMeasured(r.Page)
				if err == nil || !got.Mixed || !strings.Contains(err.Error(), r.Error) {
					t.Fatal(got, err)
				}
				reply, err := e.ReplyMeasured(engine.MeasuredReply{Method: "Page.getFrameTree", Page: r.Page, Result: json.RawMessage("{}")})
				if err == nil || reply.Action != "refuse" || !strings.Contains(err.Error(), r.Error) {
					t.Fatal(reply, err)
				}
			})
		}
		for _, r := range v.Rows {
			t.Run(r.ID, func(t *testing.T) {
				var page engine.MeasuredPage
				if r.Page != "" {
					if err := json.Unmarshal(v.Pages[r.Page], &page); err != nil {
						t.Fatal(err)
					}
				}
				var result any
				var err error
				f := engine.DispatchFacts{Method: r.Method, Params: r.Params, Page: page, Addressed: v.Proofs[r.Addressed], Context: v.Proofs[r.Context]}
				switch r.Op {
				case "command":
					result, err = e.Command(f)
				case "event":
					result, err = e.Event(f)
				case "har":
					result, err = e.HARForFrame(r.URL, r.OwnerProtected)
				case "capture":
					result, err = e.CaptureRead(r.Frame)
				case "page":
					result, err = e.PageMeasured(page)
				case "reply":
					result, err = e.ReplyMeasured(engine.MeasuredReply{Method: r.Method, Params: r.Params, Result: r.Result, Page: page, Observed: r.Observed, Addressed: f.Addressed, BackendError: r.BackendError, ObservedGeneration: r.ObservedGeneration})
				default:
					t.Fatal("unknown op", r.Op)
				}
				if err != nil {
					t.Fatal(err)
				}
				b, err := json.Marshal(result)
				if err != nil {
					t.Fatal(err)
				}
				var got any
				if err := json.Unmarshal(b, &got); err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(got, r.Expect) {
					t.Fatalf("got %s; want %v", b, r.Expect)
				}
			})
		}
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
		if p, err := e.PageMeasured(engine.MeasuredPage{}); err == nil || !p.Mixed {
			t.Fatal("clean measured page after close")
		}
		if reply, err := e.ReplyMeasured(engine.MeasuredReply{}); err == nil || reply.Action != "refuse" {
			t.Fatal("measured reply released after close")
		}
		if p, err := e.Page(engine.PageFacts{}); err == nil || !p.Mixed {
			t.Fatal("clean page after close")
		}
		if reply, err := e.Reply(engine.ReplyFacts{}); err == nil || reply.Action != "refuse" {
			t.Fatal("reply released after close")
		}
		if c, err := e.Capture(engine.PageFrame{}); err == nil || c != engine.Blank {
			t.Fatal("capture allowed after close")
		}
	}
}

func TestSheetOnExtraOriginReportsOnlyOrigins(t *testing.T) {
	var v struct {
		Proofs map[string]json.RawMessage
		Pages  map[string]json.RawMessage
		Rows   []struct {
			ID, Page, Method, Context string
			Params                    json.RawMessage
			Expect                    json.RawMessage
		}
	}
	swap := func(raw json.RawMessage) json.RawMessage {
		return json.RawMessage(strings.ReplaceAll(string(raw), "vault.sliccy.ai", "restricted.invalid"))
	}
	if err := json.Unmarshal(browsers.EngineVectorsJSON(), &v); err != nil {
		t.Fatal(err)
	}
	extra, err := engine.NewChecked(engine.Config{ExtraOrigins: []string{"https://restricted.invalid"}})
	if err != nil {
		t.Fatal(err)
	}
	plain := engine.New(engine.Config{})
	t.Cleanup(func() {
		if err := errors.Join(extra.Close(), plain.Close()); err != nil {
			t.Error(err)
		}
	})
	seen := 0
	for _, r := range v.Rows {
		if r.ID != "sheet-origin.final-query" && r.ID != "sheet-origin.map-scheme-relative" && r.ID != "network-origin.extra-info" {
			continue
		}
		seen++
		var page engine.MeasuredPage
		if err := json.Unmarshal(v.Pages[r.Page], &page); err != nil {
			t.Fatal(err)
		}
		f := engine.DispatchFacts{Method: r.Method, Params: swap(r.Params), Page: page, Context: swap(v.Proofs[r.Context])}
		for e, raw := range map[*engine.Engine]json.RawMessage{extra: swap(r.Expect), plain: json.RawMessage(`{"action":"pass"}`)} {
			got, err := e.Event(f)
			if err != nil {
				t.Fatal(err)
			}
			var want engine.EventDecision
			if err := json.Unmarshal(raw, &want); err != nil {
				t.Fatal(err)
			}
			var a, b any
			if want.Params != nil {
				if err := json.Unmarshal(got.Params, &a); err != nil {
					t.Fatal(r.ID, err)
				}
				if err := json.Unmarshal(want.Params, &b); err != nil {
					t.Fatal(err)
				}
			}
			if got.Action != want.Action || !reflect.DeepEqual(a, b) {
				t.Fatalf("%s: got %s %s; want %s", r.ID, got.Action, got.Params, raw)
			}
		}
	}
	if seen != 3 {
		t.Fatal("missing sheet-origin rows", seen)
	}
}
