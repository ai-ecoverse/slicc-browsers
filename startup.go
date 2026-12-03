package sliccbrowsers

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"
)

//go:embed startup-bundle.json
var startupBundle string

var startupGate = sync.OnceValues(func() (string, error) {
	var b struct{ Gate, Classifier string }
	err := json.Unmarshal([]byte(startupBundle), &b)
	return strings.Replace(b.Gate, "CLASSIFIER(config)", b.Classifier+"(config)", 1), err
})

type StartupOptions struct {
	Hook         string   `json:"hook"`
	Secret       string   `json:"secret"`
	ExtraOrigins []string `json:"extraOrigins,omitempty"`
	Catalog      string   `json:"catalog,omitempty"`
}

func startupID(s string) bool { return len(s) == 32 && strings.Trim(s, "0123456789abcdef") == "" }

func startupQuote(text string) string {
	var out strings.Builder
	out.WriteByte('"')
	for _, c := range utf16.Encode([]rune(text)) {
		if c >= 32 && c <= 126 && c != '"' && c != '\\' {
			out.WriteByte(byte(c))
		} else {
			fmt.Fprintf(&out, "\\u%04x", c)
		}
	}
	out.WriteByte('"')
	return out.String()
}

func StartupScript(source string, options StartupOptions) (string, error) {
	if !startupID(options.Hook) || !startupID(options.Secret) || options.Hook == options.Secret {
		return "", errors.New("invalid startup options")
	}
	if !utf8.ValidString(source) || !utf8.ValidString(options.Catalog) {
		return "", errors.New("invalid startup text")
	}
	origins := make([]string, len(options.ExtraOrigins))
	for i, s := range options.ExtraOrigins {
		if !utf8.ValidString(s) {
			return "", errors.New("invalid startup text")
		}
		origins[i] = startupQuote(s)
	}
	gate, err := startupGate()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s(%s,%s,%s,[%s],%s);", gate, startupQuote("__sliccStartup"+options.Hook), startupQuote(options.Secret), startupQuote(source), strings.Join(origins, ","), startupQuote(options.Catalog)), nil
}
