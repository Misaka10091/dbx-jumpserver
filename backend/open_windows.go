//go:build windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

// ShellExecuteW dispatches the local DBX URL without a shell or command line.
func openDBX(link string) error {
	if !strings.HasPrefix(link, "dbx://connection/new?") {
		return errors.New("invalid DBX URL")
	}
	return openLocal(link)
}

func openLocal(link string) error {
	verb, err := syscall.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	target, err := syscall.UTF16PtrFromString(link)
	if err != nil {
		return err
	}
	shell := syscall.NewLazyDLL("shell32.dll").NewProc("ShellExecuteW")
	result, _, _ := shell.Call(0, uintptrFromUTF16(verb), uintptrFromUTF16(target), 0, 0, 1)
	runtime.KeepAlive(verb)
	runtime.KeepAlive(target)
	if result <= 32 {
		return errors.New("local URL handler unavailable")
	}
	return nil
}

func chromePath() string {
	for _, folder := range []*windows.KNOWNFOLDERID{windows.FOLDERID_ProgramFiles, windows.FOLDERID_ProgramFilesX86, windows.FOLDERID_LocalAppData} {
		base, err := windows.KnownFolderPath(folder, 0)
		if err != nil || !filepath.IsAbs(base) {
			continue
		}
		path := filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe")
		if stat, err := os.Stat(path); err == nil && stat.Mode().IsRegular() {
			return path
		}
	}
	return ""
}

func openChrome(link string) error {
	path := chromePath()
	if path == "" {
		return errors.New("未找到 Google Chrome，请选择系统默认浏览器")
	}
	// 只向已安装的 Chrome 传递后端生成的 Luna 入口，不经过命令解释器。
	cmd := exec.Command(path, link)
	if err := cmd.Start(); err != nil {
		return errors.New("无法启动 Google Chrome，请检查浏览器安装")
	}
	go cmd.Wait()
	return nil
}
