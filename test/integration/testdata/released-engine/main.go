package main

import "github.com/ai-ecoverse/slicc-browsers/engine"

var (
	_ = engine.URLClass{false, engine.Ordinary, nil}
	_ = engine.TargetFacts{"about:blank", "page", "", nil, false, false, "", "", ""}
	_ = engine.PageFrame{nil, "top", "", "", "about:blank", "", "", "", nil, nil}
	_ = engine.FrameDecision{false, engine.Ordinary, engine.Allow}
)

func main() {}
