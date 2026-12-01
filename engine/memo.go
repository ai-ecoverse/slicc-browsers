package engine

import (
	"container/list"
	"encoding/json"
)

const memoEntries = 4096
const memoEntryBytes = 4096

type memoEntry struct {
	key    string
	answer json.RawMessage
}

type decisionMemo struct {
	items  map[string]*list.Element
	recent list.List
}

func (m *decisionMemo) get(input []byte) json.RawMessage {
	if item := m.items[string(input)]; item != nil {
		m.recent.MoveToFront(item)
		return item.Value.(memoEntry).answer
	}
	return nil
}

func (m *decisionMemo) add(input []byte, answer json.RawMessage) {
	if len(input)+len(answer) > memoEntryBytes {
		return
	}
	if m.items == nil {
		m.items = make(map[string]*list.Element)
	}
	if len(m.items) == memoEntries {
		old := m.recent.Back()
		delete(m.items, m.recent.Remove(old).(memoEntry).key)
	}
	key := string(input)
	m.items[key] = m.recent.PushFront(memoEntry{key, answer})
}
