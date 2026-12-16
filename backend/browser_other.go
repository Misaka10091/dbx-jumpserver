//go:build !windows

package main

import (
	"context"
	"errors"
)

type browserProcess struct{}

func (b *browserHost) open(context.Context, browserRequest) (bool, error) {
	return false, errors.New("内置 WebView2 仅支持 Windows，请使用系统默认浏览器")
}
func (b *browserHost) closeConnection(string) {}
func (b *browserHost) shutdown()              {}
func openChrome(string) error                 { return errors.New("此平台请使用系统默认浏览器打开") }
