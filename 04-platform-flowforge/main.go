// FlowForge：单文件部署的工作流调度与任务编排平台。
package main

import (
	_ "time/tzdata" // 内嵌时区数据库：精简的容器镜像里没有 /usr/share/zoneinfo 也能按时区调度

	"os"

	"flowforge/internal/cli"
)

func main() {
	os.Exit(cli.Main(os.Args[1:], os.Stdout, os.Stderr))
}
