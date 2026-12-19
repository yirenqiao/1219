//go:build !linux

package engine

import "errors"

// 非 Linux 系统没有可用的 waitid 封装：退回到“先回收、再清理进程组”的做法。
func blockUntilExited(pid int) error { return errors.ErrUnsupported }

// 非 Linux 系统没有 /proc，无法安全地确认进程组归属，因此不做清理。
func killOrphanGroups(wanted map[int]string) int { return 0 }
