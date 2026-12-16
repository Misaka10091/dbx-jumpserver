package main

import "sync"

const defaultWebMode = "external"

// WebView2 进程只接收经资产授权检查的连接入口和显示信息。
type browserRequest struct {
	Action string
	Scope  string
	Org    string
	Asset  string
	Title  string
	URL    string
	NewTab bool
}

type browserHost struct {
	mu    sync.Mutex
	child *browserProcess
}
