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
		InvalidPages []struct {
			ID, Error string
			Page      engine.ReadPageFacts
		}
		Pages map[string]engine.ReadPageFacts
		Rows  []struct {
			ID, Op, Page, Method string
			Frame                engine.ReadPageFrame
			Observed             *engine.Observation
			Params, Result       json.RawMessage
			Expect               any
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
		for _, r := range v.InvalidPages {
			t.Run(r.ID, func(t *testing.T) {
				got, err := e.PageRead(r.Page)
				if err == nil || !got.Mixed || !strings.Contains(err.Error(), r.Error) {
					t.Fatal(got, err)
				}
				reply, err := e.ReplyRead(engine.ReadReplyFacts{Method: "Page.getFrameTree", Page: r.Page, Result: json.RawMessage("{}")})
				if err == nil || reply.Action != "refuse" || !strings.Contains(err.Error(), r.Error) {
					t.Fatal(reply, err)
				}
			})
		}
		for _, r := range v.Rows {
			t.Run(r.ID, func(t *testing.T) {
				page := v.Pages[r.Page]
				var result any
				var err error
				switch r.Op {
				case "capture":
					result, err = e.CaptureRead(r.Frame)
				case "page":
					result, err = e.PageRead(page)
				case "reply":
					result, err = e.ReplyRead(engine.ReadReplyFacts{Method: r.Method, Params: r.Params, Result: r.Result, Page: page, Observed: r.Observed})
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
