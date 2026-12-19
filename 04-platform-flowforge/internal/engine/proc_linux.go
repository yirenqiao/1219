//go:build linux

package engine

import (
	"bytes"
	"os"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// blockUntilExited 阻塞到进程退出，但不回收它（WNOWAIT）。
// 进程保持僵尸状态期间它的 pid / pgid 不会被系统复用，此时向进程组发信号不会误伤无关进程。
func blockUntilExited(pid int) error {
	var info [128]byte // siginfo_t，内容不需要
	for {
		_, _, errno := syscall.Syscall6(syscall.SYS_WAITID, 1 /* P_PID */, uintptr(pid),
			uintptr(unsafe.Pointer(&info[0])), syscall.WEXITED|syscall.WNOWAIT, 0, 0)
		if errno == 0 {
			return nil
		}
		if errno != syscall.EINTR {
			return errno
		}
	}
}

// killOrphanGroups 清理上一次服务进程异常退出后遗留的任务进程组。
// wanted 是 进程组号 → 运行 id；只有当组内确实存在带有 FLOWFORGE_RUN_ID=<运行 id> 环境变量的进程时才发送 SIGKILL，
// 避免进程号被复用后误杀无关进程。返回被清理的进程组数量。
func killOrphanGroups(wanted map[int]string) int {
	if len(wanted) == 0 {
		return 0
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 0
	}
	confirmed := map[int]bool{}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		// 格式：pid (comm) state ppid pgrp ...；comm 里可能有空格和括号，从最后一个 ')' 之后解析
		idx := bytes.LastIndexByte(stat, ')')
		if idx < 0 {
			continue
		}
		fields := strings.Fields(string(stat[idx+1:]))
		if len(fields) < 3 {
			continue
		}
		pgrp, err := strconv.Atoi(fields[2])
		if err != nil {
			continue
		}
		runID, ok := wanted[pgrp]
		if !ok || confirmed[pgrp] || pid == os.Getpid() {
			continue
		}
		environ, err := os.ReadFile("/proc/" + e.Name() + "/environ")
		if err != nil {
			continue
		}
		marker := []byte("FLOWFORGE_RUN_ID=" + runID)
		for _, kv := range bytes.Split(environ, []byte{0}) {
			if bytes.Equal(kv, marker) {
				confirmed[pgrp] = true
				break
			}
		}
	}
	for pgrp := range confirmed {
		syscall.Kill(-pgrp, syscall.SIGKILL)
	}
	return len(confirmed)
}
