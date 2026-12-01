package sliccbrowsers

import _ "embed"

//go:embed engine-vectors.json
var engineVectorsJSON string

//go:embed schema/engine-vectors.schema.json
var engineVectorsSchema string

func EngineVectorsJSON() []byte { return []byte(engineVectorsJSON) }

func EngineVectorsSchemaJSON() []byte { return []byte(engineVectorsSchema) }
