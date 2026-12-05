package integration

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"

	browsers "github.com/ai-ecoverse/slicc-browsers"
	"github.com/ai-ecoverse/slicc-browsers/engine"
)

func TestMappedIntervalContract(t *testing.T) {
	read := func(name string) []byte {
		t.Helper()
		b, err := os.ReadFile("testdata/mapped-reply/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	encode := func(v any) []byte {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	decoded := func(b []byte) map[string]any {
		t.Helper()
		var v map[string]any
		if err := json.Unmarshal(b, &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	var cases []struct {
		Fields           map[string]any
		Mapped, Interval bool
	}
	if err := json.Unmarshal(read("cases.json"), &cases); err != nil {
		t.Fatal(err)
	}
	e := engine.Default()
	for _, tc := range cases {
		input := decoded(read("reply.json"))
		delete(input, "observed")
		for k, v := range tc.Fields {
			input[k] = v
		}
		wire := encode(input)
		var m engine.MappedReply
		var i engine.IntervalReply
		merr, ierr := json.Unmarshal(wire, &m), json.Unmarshal(wire, &i)
		if (merr == nil) != tc.Mapped || (ierr == nil) != tc.Interval {
			t.Fatal(tc, merr, ierr)
		}
		if merr != nil {
			continue
		}
		out := decoded(encode(m))
		if !reflect.DeepEqual(out["observed"], input["observed"]) || out["page"].(map[string]any)["frames"].([]any)[0].(map[string]any)["targetId"] != "page" {
			t.Fatal(out)
		}
		mapped, err := e.ReplyMapped(m)
		if err != nil {
			t.Fatal(err)
		}
		obs, _ := input["observed"].(map[string]any)
		if (mapped.Action == "refuse") != (obs["failedChild"] == true) {
			t.Fatal(tc, mapped)
		}
		if !tc.Interval {
			if _, err := json.Marshal(engine.IntervalReply(m)); err == nil {
				t.Fatal("marshaled an unmeasured interval")
			}
			if v, err := e.ReplyInterval(engine.IntervalReply(m)); err == nil || v.Action != "refuse" {
				t.Fatal(v, err)
			}
			continue
		}
		if !reflect.DeepEqual(decoded(encode(i)), out) {
			t.Fatal("interval changed wire facts")
		}
		v, err := e.ReplyInterval(i)
		if err != nil || !reflect.DeepEqual(v, mapped) {
			t.Fatal(v, err)
		}
	}
	var vectors struct{ Pages, Proofs map[string]any }
	if err := json.Unmarshal(browsers.EngineVectorsJSON(), &vectors); err != nil {
		t.Fatal(err)
	}
	page := vectors.Pages["failedChildOrdinarySibling"].(map[string]any)
	input := map[string]any{"method": "Target.attachToTarget", "params": map[string]any{"targetId": "top", "flatten": true}, "result": map[string]any{"sessionId": "new", "discard": true}, "addressed": vectors.Proofs["recordedRoot"], "observed": map[string]any{"revision": "r1", "mixed": false, "failedChild": true}, "page": page}
	for _, present := range []bool{true, false} {
		if !present {
			for _, f := range page["frames"].([]any) {
				delete(f.(map[string]any), "targetId")
			}
		}
		var i engine.IntervalReply
		if err := json.Unmarshal(encode(input), &i); err != nil {
			t.Fatal(err)
		}
		v, err := e.ReplyInterval(i)
		if err != nil || present != (string(v.Result) == `{"sessionId":"new"}`) || !present && v.Action != "refuse" {
			t.Fatal(present, v, err)
		}
	}
	page["frames"].([]any)[0].(map[string]any)["targetId"] = nil
	var i engine.IntervalReply
	if err := json.Unmarshal(encode(input), &i); err == nil {
		t.Fatal("accepted null placement")
	}
}
