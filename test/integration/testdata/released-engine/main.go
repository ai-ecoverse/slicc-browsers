package main

import (
	browsers "github.com/ai-ecoverse/slicc-browsers"
	"github.com/ai-ecoverse/slicc-browsers/engine"
)

var (
	_ = browsers.Catalog{1, 0, nil, browsers.Electron{}, browsers.Rank{}, browsers.Discovery{}, browsers.Seven{}, browsers.ProtectedOrigins{}, browsers.CredentialOrigins{}, nil, browsers.Profiles{}, browsers.Launch{}, browsers.Platforms{}}
	_ = engine.URLClass{false, engine.Ordinary, nil}
	_ = engine.TargetFacts{"about:blank", "page", "", nil, false, false, "", "", ""}
	_ = engine.PageFrame{nil, "top", "", "", "about:blank", "", "", "", nil, nil}
	_ = engine.FrameDecision{false, engine.Ordinary, engine.Allow}
)

func main() {}
