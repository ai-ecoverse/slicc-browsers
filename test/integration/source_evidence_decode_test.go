package integration

import (
	"encoding/json"
	"testing"

	"github.com/ai-ecoverse/slicc-browsers/engine"
)

func TestSourceAssessmentJSON(t *testing.T) {
	var actual engine.SourceAssessment
	for _, s := range []string{
		`{"record":"announcement","observation":{"kind":"unattributed"}}`,
		`{"record":"published","observation":{"kind":"contrary","reason":"sourceMap"}}`,
		`{"record":"unmatched","observation":{"kind":"unmatched"}}`,
	} {
		if err := json.Unmarshal([]byte(s), &actual); err != nil {
			t.Fatal(err)
		}
	}
	for _, s := range []string{
		`null`, `[]`, `{}`, `{"record":"published"}`, `{"record":null,"observation":null}`,
		`{"record":"unmatched","observation":{"kind":"unattributed"}}`,
		`{"record":"published","observation":{"kind":"unmatched"}}`,
		`{"record":"published","observation":{"kind":"contrary","reason":"unattributed"}}`,
		`{"record":"published","observation":{"kind":"unattributed","reason":"resource"}}`,
		`{"record":"published","observation":{"kind":"contrary"}}`,
		`{"record":"published","observation":{"kind":"allowed"}}`,
		`{"record":"allowed","observation":{"kind":"unattributed"}}`,
		`{"record":"published","observation":{"kind":"unattributed"},"allow":true}`,
	} {
		if json.Unmarshal([]byte(s), &actual) == nil {
			t.Fatalf("accepted invalid metadata: %s", s)
		}
	}
}
