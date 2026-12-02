package engine

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"sync"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

//go:embed engine.wasm
var wasm []byte

const ABI = 1

type Config struct {
	Catalog       string               `json:"catalog,omitempty"`
	ExtraOrigins  []string             `json:"extraOrigins,omitempty"`
	RuntimeConfig wazero.RuntimeConfig `json:"-"`
}

type compiled struct {
	runtime wazero.Runtime
	module  wazero.CompiledModule
}

func compile(config wazero.RuntimeConfig) (*compiled, error) {
	ctx := context.Background()
	r := wazero.NewRuntimeWithConfig(ctx, config)
	m, err := r.CompileModule(ctx, wasm)
	if err != nil {
		return nil, errors.Join(err, r.Close(ctx))
	}
	return &compiled{r, m}, nil
}

var shared = sync.OnceValues(func() (*compiled, error) { return compile(DefaultRuntimeConfig()) })
var singleton Engine

type Engine struct {
	mu     sync.Mutex
	config Config
	code   *compiled
	module api.Module
	closed bool
	memo   decisionMemo
}

func Default() *Engine { return &singleton }

func New(config Config) *Engine {
	config.ExtraOrigins = slices.Clone(config.ExtraOrigins)
	return &Engine{config: config}
}

func NewChecked(config Config) (*Engine, error) {
	e := New(config)
	if err := e.initialize(); err != nil {
		return nil, errors.Join(err, e.Close())
	}
	return e, nil
}

func (e *Engine) Close() error {
	if e == &singleton {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.closed = true
	e.memo = decisionMemo{}
	err := e.reset()
	if e.config.RuntimeConfig != nil && e.code != nil {
		err = errors.Join(err, e.code.runtime.Close(context.Background()))
	}
	e.code = nil
	return err
}

func (e *Engine) reset() error {
	if e.module == nil {
		return nil
	}
	err := e.module.Close(context.Background())
	e.module = nil
	return err
}

func (e *Engine) initialize() error {
	if e.closed {
		return errors.New("engine closed")
	}
	if e.module != nil {
		return nil
	}
	var err error
	if e.code == nil {
		if e.config.RuntimeConfig == nil {
			e.code, err = shared()
		} else {
			e.code, err = compile(e.config.RuntimeConfig)
		}
		if err != nil {
			return err
		}
	}
	e.module, err = e.code.runtime.InstantiateModule(context.Background(), e.code.module, wazero.NewModuleConfig().WithName("").WithStartFunctions())
	if err != nil {
		return err
	}
	abi, err := invoke(e.module, "engine_abi")
	if err != nil {
		return err
	}
	if len(abi) != 1 || abi[0] != ABI {
		return errors.New("unsupported engine ABI")
	}
	input, err := json.Marshal(e.config)
	if err != nil {
		return err
	}
	data, err := exchange(e.module, "engine_init", input)
	if err != nil {
		return err
	}
	if string(data) != "true" {
		return errors.New("engine initialization failed")
	}
	return nil
}

func invoke(m api.Module, name string, args ...uint64) ([]uint64, error) {
	f := m.ExportedFunction(name)
	if f == nil {
		return nil, fmt.Errorf("missing engine export %s", name)
	}
	return f.Call(context.Background(), args...)
}

func exchange(m api.Module, name string, input []byte) (json.RawMessage, error) {
	length := uint64(len(input))
	if length > math.MaxUint32 {
		return nil, errors.New("engine request too large")
	}
	alloc, err := invoke(m, "engine_alloc", length)
	if err != nil {
		return nil, err
	}
	mem := m.ExportedMemory("memory")
	if mem == nil || len(alloc) != 1 || !mem.Write(uint32(alloc[0]), input) {
		return nil, errors.New("invalid engine input buffer")
	}
	result, err := invoke(m, name, alloc[0], length)
	if err != nil {
		return nil, err
	}
	if len(result) != 1 {
		return nil, errors.New("invalid engine result")
	}
	ptr, size := uint32(result[0]>>32), uint32(result[0])
	data, ok := mem.Read(ptr, size)
	if !ok {
		return nil, errors.New("invalid engine output buffer")
	}
	var answer map[string]json.RawMessage
	if err := json.Unmarshal(data, &answer); err != nil {
		return nil, err
	}
	if _, err := invoke(m, "engine_free", uint64(ptr), uint64(size)); err != nil {
		return nil, err
	}
	if _, err := invoke(m, "engine_free", alloc[0], length); err != nil {
		return nil, err
	}
	if msg, ok := answer["error"]; ok {
		return nil, fmt.Errorf("engine: %s", msg)
	}
	if v := answer["ok"]; len(answer) == 1 && len(v) > 0 && !bytes.Equal(v, []byte("null")) {
		return v, nil
	}
	return nil, errors.New("invalid engine response")
}

func decode[T any](data json.RawMessage) (T, error) {
	var value T
	err := json.Unmarshal(data, &value)
	return value, err
}

func call[T any](e *Engine, request any) (T, error) {
	return callJSON(e, request, false, decode[T])
}

func callJSON[T any](e *Engine, request any, memoize bool, read func(json.RawMessage) (T, error)) (T, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	var zero T
	if err := e.initialize(); err != nil {
		return zero, errors.Join(err, e.reset())
	}
	input, err := json.Marshal(request)
	if err != nil {
		return zero, err
	}
	if memoize && len(input) <= memoEntryBytes {
		if data := e.memo.get(input); data != nil {
			return read(data)
		}
	}
	data, err := exchange(e.module, "engine_call", input)
	if err != nil {
		return zero, errors.Join(err, e.reset())
	}
	value, err := read(data)
	if err != nil {
		return zero, errors.Join(err, e.reset())
	}
	if memoize {
		e.memo.add(input, data)
	}
	return value, nil
}
