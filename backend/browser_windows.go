package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

type browserProcess struct {
	cmd     *exec.Cmd
	input   io.WriteCloser
	replies chan string
	done    chan struct{}
}

func startBrowser() (*browserProcess, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	root := filepath.Clean(filepath.Join(filepath.Dir(executable), "..", ".."))
	data := os.Getenv("DBX_PLUGIN_DATA_DIR")
	if !filepath.IsAbs(data) {
		return nil, errors.New("DBX 未提供有效的插件数据目录")
	}
	program := filepath.Join(root, "browser-bin", "JumpServerBrowser.exe")
	cmd := exec.Command(program)
	cmd.Dir = filepath.Dir(program)
	cmd.SysProcAttr = &windows.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.Env = []string{"DBX_PLUGIN_DATA_DIR=" + data}
	for _, key := range []string{"SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "SystemDrive", "COMSPEC", "PATH", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH"} {
		if value := os.Getenv(key); value != "" {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, errors.New("无法启动内置浏览器，请检查安装包或右键选择 Chrome")
	}
	child := &browserProcess{cmd: cmd, input: in, replies: make(chan string, 1), done: make(chan struct{})}
	go func() {
		defer close(child.done)
		defer in.Close()
		defer cmd.Wait()
		defer close(child.replies)
		scanner := bufio.NewScanner(out)
		for scanner.Scan() {
			// 使用一个请求对应一个简短响应的协议，避免网页内容进入 DBX 日志。
			select {
			case child.replies <- scanner.Text():
			default:
				// 进程只应回答一次。协议失步后停止重用该窗口。
				_ = cmd.Process.Kill()
				return
			}
		}
	}()
	return child, nil
}

// 调用方持有 browserHost.mu。断管时仅重试一次，运行时错误由用户选择外部浏览器。
func (b *browserHost) open(ctx context.Context, req browserRequest) (bool, error) {
	for attempt := 0; attempt < 2; attempt++ {
		if b.child == nil {
			child, err := startBrowser()
			if err != nil {
				return false, err
			}
			b.child = child
		}
		reply := b.send(ctx, req, 30*time.Second)
		switch reply {
		case "opened", "reused":
			return reply == "reused", nil
		case "closed":
			b.stop()
		case "cancel":
			return false, errors.New("已取消打开内置浏览器")
		case "timeout":
			return false, errors.New("内置浏览器响应超时，请重试或右键选择 Chrome")
		case "runtime":
			return false, errors.New("WebView2 Runtime 不可用，请安装运行时或右键选择 Chrome")
		default:
			return false, errors.New("内置浏览器初始化失败，请检查 WebView2 和数据目录，或右键选择 Chrome")
		}
	}
	return false, errors.New("浏览器窗口已关闭，请重新打开")
}

func (b *browserHost) send(ctx context.Context, req browserRequest, limit time.Duration) string {
	child := b.child
	// 窗口进程无响应时，管道写入也必须受超时保护。
	result := make(chan string, 1)
	go func() {
		if err := json.NewEncoder(child.input).Encode(req); err != nil {
			result <- "closed"
			return
		}
		reply, ok := <-child.replies
		if !ok {
			reply = "closed"
		}
		result <- reply
	}()
	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case reply := <-result:
		return reply
	case <-timer.C:
	case <-ctx.Done():
	}
	b.stop()
	return "timeout"
}

func (b *browserHost) stop() {
	child := b.child
	b.child = nil
	if child == nil {
		return
	}
	_ = child.input.Close()
	select {
	case <-child.done:
	case <-time.After(2 * time.Second):
		_ = child.cmd.Process.Kill()
	}
}

func (b *browserHost) closeConnection(scope string) {
	if b.child == nil {
		return
	}
	reply := b.send(context.Background(), browserRequest{Action: "close", Scope: scope}, 4*time.Second)
	if reply != "alive" {
		b.stop()
	}
}

func (b *browserHost) shutdown() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.stop()
}
