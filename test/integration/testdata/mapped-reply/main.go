package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/ai-ecoverse/slicc-browsers/engine"
)

func project(data []byte, interval bool) (engine.ReplyDecision, error) {
	e := engine.Default()
	if interval {
		var facts engine.IntervalReply
		if err := json.Unmarshal(data, &facts); err != nil {
			return engine.ReplyDecision{}, err
		}
		return e.ReplyInterval(facts)
	}
	var facts engine.MappedReply
	if err := json.Unmarshal(data, &facts); err != nil {
		return engine.ReplyDecision{}, err
	}
	return e.ReplyMapped(facts)
}

func run() error {
	interval := flag.Bool("interval", false, "require a measured failed-child interval")
	flag.Parse()
	data, err := io.ReadAll(os.Stdin)
	if err != nil {
		return err
	}
	decision, err := project(data, *interval)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(decision)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
