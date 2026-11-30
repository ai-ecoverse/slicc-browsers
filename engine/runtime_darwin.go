//go:build darwin

package engine

import "github.com/tetratelabs/wazero"

func DefaultRuntimeConfig() wazero.RuntimeConfig { return wazero.NewRuntimeConfigInterpreter() }
