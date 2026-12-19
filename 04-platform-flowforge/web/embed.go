// Package web 把单页前端的静态文件嵌入二进制。
package web

import "embed"

// Static 是界面的全部静态文件（static/ 目录）。
//
//go:embed static
var Static embed.FS
