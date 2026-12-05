package integration

import (
	"encoding/json"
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
