package integration

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"github.com/ai-ecoverse/slicc-browsers/engine"
	"github.com/tetratelabs/wazero"
)

func TestSourceEvidence(t *testing.T) {
	b, err := os.ReadFile("testdata/source-evidence.json")
	if err != nil {
		t.Fatal(err)
	}
	var row struct {
		Facts    engine.SourceEvidenceFacts
		Expected []engine.SourceAssessment
	}
	if err := json.Unmarshal(b, &row); err != nil {
		t.Fatal(err)
	}
	for _, cfg := range []engine.Config{{}, {RuntimeConfig: wazero.NewRuntimeConfigInterpreter()}} {
		e := engine.New(cfg)
		got, err := e.SourceEvidence(row.Facts)
		if err != nil || !reflect.DeepEqual(got, row.Expected) {
			t.Fatalf("source assessment: %v, %v", got, err)
		}
		bad := row.Facts
		bad.Sources = []json.RawMessage{json.RawMessage(`{"stage":"use"}`)}
		if got, err := e.SourceEvidence(bad); got != nil || err == nil {
			t.Fatalf("malformed source facts: %v, %v", got, err)
		}
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
