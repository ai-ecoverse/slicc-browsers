package main

import (
	browsers "github.com/ai-ecoverse/slicc-browsers"
	"github.com/ai-ecoverse/slicc-browsers/engine"
)

var (
	_        = browsers.Catalog{1, 0, nil, browsers.Electron{}, browsers.Rank{}, browsers.Discovery{}, browsers.Seven{}, browsers.ProtectedOrigins{}, browsers.CredentialOrigins{}, nil, browsers.Profiles{}, browsers.Launch{}, browsers.Platforms{}}
	_        = engine.URLClass{false, engine.Ordinary, nil}
	_        = engine.TargetFacts{"about:blank", "page", "", nil, false, false, "", "", ""}
	_        = engine.PageFrame{nil, "top", "", "", "about:blank", "", "", "", nil, nil}
	_        = engine.FrameDecision{false, engine.Ordinary, engine.Allow}
	measured = engine.MeasuredPage{[]engine.DocumentEvidence{}, new(uint64), []engine.MeasuredFrame{}, "r", &engine.Viewport{}}
	dispatch = engine.DispatchFacts{"method", []byte("1"), measured, []byte("2"), []byte("3")}
	reply    = engine.MeasuredReply{[]byte("4"), new(uint64), "method", []byte("5"), []byte("6"), measured, &engine.Observation{}, []byte("7")}
)

func releasedStep(s browsers.GuardStep) browsers.GuardStep {
	return browsers.GuardStep{s.Client, s.RedirectSecret, s.ErrorPage, s.CloseProtectedShape, s.ProtectedParentIframes, s.CredentialExport, s.SignInHold, s.CookiePlant, s.SpawnWorker, s.Frame, s.ProbeSessions, s.Secret, s.Unparseable, s.ExtensionWorld, s.ExtensionFrame, s.ClientTools, s.MixedPage, s.FrameRead, s.BFCacheRestore, s.IsolatedWorld, s.Observer, s.Origin, s.Text, s.CDP, s.Params, s.Refusable, s.ReuseSession, s.BindSession, s.Via, s.RawTarget, s.Refusal, s.Page, s.URL, s.Hops, s.From, s.Context, s.Expression, s.Credentials, s.Status, s.Background, s.Answer, s.Children, s.Where, s.Settle, s.Wait, s.Paused, s.Guess, s.Session, s.As, s.On, s.Requires, s.FailedReadDocument, s.HistoryLock, s.SealedAttach}
}

func main() {
	_ = releasedStep(browsers.GuardStep{})
	if string(dispatch.Params)+string(dispatch.Addressed)+string(dispatch.Context)+string(reply.BackendError)+string(reply.Params)+string(reply.Result)+string(reply.Addressed) != "1234567" {
		panic("released aggregate order changed")
	}
}
