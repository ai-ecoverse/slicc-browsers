package engine

import (
	"encoding/json"
	"errors"
)

type SourceEvidenceFacts struct {
	Page      MeasuredPage      `json:"page"`
	Addressed json.RawMessage   `json:"addressed"`
	Sources   []json.RawMessage `json:"sources"`
}

type SourceObservation struct {
	Kind   string `json:"kind"`
	Reason string `json:"reason,omitempty"`
}

type SourceAssessment struct {
	Record      string            `json:"record"`
	Observation SourceObservation `json:"observation"`
}

func (s *SourceAssessment) UnmarshalJSON(data []byte) error {
	var row, obs map[string]json.RawMessage
	var v SourceAssessment
	bad := errors.New("invalid engine source assessment")
	if err := json.Unmarshal(data, &row); err != nil {
		return err
	}
	if len(row) != 2 || json.Unmarshal(row["record"], &v.Record) != nil || json.Unmarshal(row["observation"], &obs) != nil || json.Unmarshal(obs["kind"], &v.Observation.Kind) != nil {
		return bad
	}
	switch v.Record {
	case "unmatched", "announcement", "unissued", "ambiguous", "afterCut", "published":
	default:
		return bad
	}
	if (v.Record == "unmatched") != (v.Observation.Kind == "unmatched") {
		return bad
	}
	switch v.Observation.Kind {
	case "unmatched", "unattributed", "documentWatch":
		if len(obs) != 1 {
			return bad
		}
	case "contrary":
		if len(obs) != 2 || json.Unmarshal(obs["reason"], &v.Observation.Reason) != nil {
			return bad
		}
		switch v.Observation.Reason {
		case "resource", "debugSymbols", "sourceMap":
		default:
			return bad
		}
	default:
		return bad
	}
	*s = v
	return nil
}

func (e *Engine) SourceEvidence(f SourceEvidenceFacts) ([]SourceAssessment, error) {
	return callJSON(e, struct {
		Op    string              `json:"op"`
		Facts SourceEvidenceFacts `json:"facts"`
	}{"sourceEvidence", f}, false, func(data json.RawMessage) ([]SourceAssessment, error) {
		var rows []SourceAssessment
		if err := json.Unmarshal(data, &rows); err != nil {
			return nil, err
		}
		if rows == nil || len(rows) != len(f.Sources) {
			return nil, errors.New("invalid source assessment count")
		}
		return rows, nil
	})
}
