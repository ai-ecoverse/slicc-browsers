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

func TestMappedWireAndReleasedFacts(t *testing.T) {
	var v struct{ Pages, Proofs map[string]json.RawMessage }
	if err := json.Unmarshal(browsers.EngineVectorsJSON(), &v); err != nil {
		t.Fatal(err)
	}
	decode := func(raw []byte, to any) {
		t.Helper()
		if err := json.Unmarshal(raw, to); err != nil {
			t.Fatal(err)
		}
	}
	encode := func(f any) []byte {
		t.Helper()
		b, err := json.Marshal(f)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	var page engine.MappedPage
	decode(v.Pages["attach-identity"], &page)
	f := engine.MappedDispatchFacts{Method: "Target.attachToTarget", Params: json.RawMessage(`{"targetId":"sibling","flatten":true}`), Page: page, Addressed: v.Proofs["attach-identity-page-same-spelling"]}
	var mapped engine.MappedDispatchFacts
	decode(encode(f), &mapped)
	if !reflect.DeepEqual(encode(f), encode(mapped)) {
		t.Fatal("lost mapped dispatch evidence")
	}
	id := mapped.Page.Frames[3].TargetID
	if id == nil || *id != "sibling" {
		t.Fatal("missing target ID")
	}
	e := engine.Default()
	got, err := e.CommandMapped(mapped)
	if err != nil || got.Action != "allow" || got.ReplyFilter != "guardedAttachment" {
		t.Fatal(got, err)
	}
	for _, bad := range []string{"", "oopif"} {
		mapped.Page.Frames[3].TargetID = &bad
		if _, err = e.CommandMapped(mapped); err == nil {
			t.Fatal("accepted invalid target placement", bad)
		}
	}
	for i := range mapped.Page.Frames {
		mapped.Page.Frames[i].TargetID = nil
	}
	var old engine.DispatchFacts
	decode(encode(mapped), &old)
	plain, err := e.Command(old)
	if err != nil || plain.Action != "refuse" {
		t.Fatal(plain, err)
	}
	same, err := e.CommandMapped(mapped)
	if err != nil || same != plain {
		t.Fatal(same, err)
	}
	op, err := e.PageMeasured(old.Page)
	if err != nil {
		t.Fatal(err)
	}
	mp, err := e.PageMapped(mapped.Page)
	if err != nil || !reflect.DeepEqual(mp, op) {
		t.Fatal(mp, err)
	}
	old.Method = "Page.loadEventFired"
	old.Params = json.RawMessage(`{"timestamp":1}`)
	mapped.Method, mapped.Params = old.Method, old.Params
	oe, err := e.Event(old)
	if err != nil {
		t.Fatal(err)
	}
	me, err := e.EventMapped(mapped)
	if err != nil || !reflect.DeepEqual(me, oe) {
		t.Fatal(me, err)
	}
	var recovered engine.MappedPage
	decode(v.Pages["failedChildRecovered"], &recovered)
	failed := true
	r := engine.MappedReply{Method: "Page.captureScreenshot", Params: json.RawMessage("{}"), Result: json.RawMessage(`{"data":"fixture"}`), Page: recovered, Observed: &engine.MappedObservation{Observation: engine.Observation{Revision: "r1"}, FailedChild: &failed}}
	var rr engine.MappedReply
	decode(encode(r), &rr)
	if rr.Observed.FailedChild == nil || !*rr.Observed.FailedChild || !reflect.DeepEqual(encode(rr), encode(r)) {
		t.Fatal("lost interval evidence")
	}
	reject, err := e.ReplyInterval(engine.IntervalReply(rr))
	if err != nil || reject.Action != "refuse" {
		t.Fatal(reject, err)
	}
	rr.Observed.FailedChild = nil
	if strings.Contains(string(encode(rr)), "failedChild") {
		t.Fatal("invented interval observation")
	}
	if missing, err := e.ReplyInterval(engine.IntervalReply(rr)); err == nil || missing.Action != "refuse" {
		t.Fatal(missing, err)
	}
	missing := rr
	missing.Observed = nil
	if d, err := e.ReplyInterval(engine.IntervalReply(missing)); err == nil || d.Action != "refuse" {
		t.Fatal(d, err)
	}
	var legacy engine.MeasuredReply
	decode(encode(rr), &legacy)
	failed = false
	rr.Observed.FailedChild = &failed
	if !strings.Contains(string(encode(rr)), `"failedChild":false`) {
		t.Fatal("lost measured negative")
	}
	p, err := e.ReplyMeasured(legacy)
	if err != nil || len(p.Result) == 0 {
		t.Fatal(p, err)
	}
	pr, err := e.ReplyInterval(engine.IntervalReply(rr))
	if err != nil || !reflect.DeepEqual(pr, p) {
		t.Fatal(pr, err)
	}
}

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
			Page      engine.MappedPage
		}
		Proofs map[string]json.RawMessage
		Pages  map[string]json.RawMessage
		Rows   []struct {
			ID, Op, Page, Method, Addressed, Context string
			URL                                      string
			OwnerProtected                           *bool
			Frame                                    engine.ReadPageFrame
			Observed                                 *engine.MappedObservation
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
			var page engine.MappedPage
			if err := json.Unmarshal(v.Pages[route.Page], &page); err != nil {
				t.Fatal(err)
			}
			for _, method := range v.CommandMatrix.Methods {
				got, err := e.CommandMapped(engine.MappedDispatchFacts{Method: method, Params: json.RawMessage("{}"), Page: page, Addressed: v.Proofs[route.Addressed]})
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
				got, err := e.PageMapped(r.Page)
				if err == nil || !got.Mixed || !strings.Contains(err.Error(), r.Error) {
					t.Fatal(got, err)
				}
				reply, err := e.ReplyMapped(engine.MappedReply{Method: "Page.getFrameTree", Page: r.Page, Result: json.RawMessage("{}")})
				if err == nil || reply.Action != "refuse" || !strings.Contains(err.Error(), r.Error) {
					t.Fatal(reply, err)
				}
			})
		}
		for _, r := range v.Rows {
			t.Run(r.ID, func(t *testing.T) {
				var page engine.MappedPage
				if r.Page != "" {
					if err := json.Unmarshal(v.Pages[r.Page], &page); err != nil {
						t.Fatal(err)
					}
				}
				var result any
				var err error
				f := engine.MappedDispatchFacts{Method: r.Method, Params: r.Params, Page: page, Addressed: v.Proofs[r.Addressed], Context: v.Proofs[r.Context]}
				switch r.Op {
				case "command":
					result, err = e.CommandMapped(f)
				case "event":
					result, err = e.EventMapped(f)
				case "har":
					result, err = e.HARForFrame(r.URL, r.OwnerProtected)
				case "capture":
					result, err = e.CaptureRead(r.Frame)
				case "page":
					result, err = e.PageMapped(page)
				case "reply":
					result, err = e.ReplyMapped(engine.MappedReply{Method: r.Method, Params: r.Params, Result: r.Result, Page: page, Observed: r.Observed, Addressed: f.Addressed, BackendError: r.BackendError, ObservedGeneration: r.ObservedGeneration})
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
