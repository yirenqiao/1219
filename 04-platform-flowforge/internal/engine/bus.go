package engine

import (
	"sync"
	"sync/atomic"

	"flowforge/internal/store"
)

// Event 是推送给订阅者（SSE）的事件。
type Event struct {
	Type string     // "run"：运行状态变化；"workflows"：定义或暂停状态变化
	Run  *store.Run // Type 为 "run" 时的不可变快照
}

// Subscription 是一个订阅。消费太慢导致缓冲区写满时事件会被丢弃并置位 Lagged，
// 订阅者应通知客户端重新拉取全量数据。
type Subscription struct {
	C      chan Event
	lagged atomic.Bool
}

// TakeLagged 返回并清除“有事件被丢弃”的标记。
func (s *Subscription) TakeLagged() bool { return s.lagged.Swap(false) }

// Bus 是进程内的事件广播。
type Bus struct {
	mu   sync.Mutex
	subs map[*Subscription]struct{}
}

// NewBus 创建事件总线。
func NewBus() *Bus { return &Bus{subs: map[*Subscription]struct{}{}} }

// Subscribe 新建订阅。
func (b *Bus) Subscribe() *Subscription {
	s := &Subscription{C: make(chan Event, 256)}
	b.mu.Lock()
	b.subs[s] = struct{}{}
	b.mu.Unlock()
	return s
}

// Unsubscribe 取消订阅。
func (b *Bus) Unsubscribe(s *Subscription) {
	b.mu.Lock()
	delete(b.subs, s)
	b.mu.Unlock()
}

// Count 返回当前订阅数。
func (b *Bus) Count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subs)
}

// Publish 向所有订阅者投递事件，永不阻塞。
func (b *Bus) Publish(ev Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for s := range b.subs {
		select {
		case s.C <- ev:
		default:
			s.lagged.Store(true)
		}
	}
}
