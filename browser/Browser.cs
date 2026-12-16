using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// 仅从父进程的匿名管道收取命令，不监听本地端口，不向网页暴露宿主对象。
internal sealed class BrowserRequest {
    public string Action { get; set; }
    public string Scope { get; set; }
    public string Org { get; set; }
    public string Asset { get; set; }
    public string Title { get; set; }
    public string URL { get; set; }
    public bool NewTab { get; set; }

    public bool Valid() {
        if (!Regex.IsMatch(Scope ?? "", @"\A[a-f0-9]{64}\z")) return false;
        if (Action == "close") return true;
        Uri u;
        if (Action != "open" || !Uri.TryCreate(URL, UriKind.Absolute, out u) ||
            !(u.Scheme == "https" || (u.Scheme == "http" && u.IsLoopback)) ||
            u.UserInfo.Length != 0 || u.Fragment.Length != 0 ||
            !u.AbsolutePath.EndsWith("/luna/connect", StringComparison.Ordinal) ||
            !Regex.IsMatch(Org ?? "", @"\A[a-zA-Z0-9_-]{1,128}\z") ||
            !Regex.IsMatch(Asset ?? "", @"\A[a-zA-Z0-9_-]{1,128}\z")) return false;
        return u.Query == "?login_to=" + Asset + "&oid=" + Org + "&type=asset";
    }
}

internal sealed class AppTab {
    internal BrowserRequest Request;
    internal WebView2 View;
    internal Panel Header;
    internal Button Name;
    internal bool Popup;
    internal bool Broken;
    internal string Status;
}

internal sealed class BrowserWindow : Form {
    internal readonly List<AppTab> Tabs = new List<AppTab>();
    internal AppTab Current;
    private readonly FlowLayoutPanel strip = new FlowLayoutPanel();
    private readonly Panel content = new Panel();
    private readonly ToolStrip tools = new ToolStrip();
    private readonly ToolStripLabel location = new ToolStripLabel();
    private readonly ToolStripButton back = new ToolStripButton();
    private readonly ToolStripButton forward = new ToolStripButton();
    private readonly ToolStripButton fullscreen = new ToolStripButton();
    private readonly ToolTip tips = new ToolTip();
    private readonly string dataRoot;
    private readonly Color ink = Color.FromArgb(32, 51, 63);
    private readonly Color accent = Color.FromArgb(0, 116, 96);
    private readonly Color pale = Color.FromArgb(233, 239, 243);
    private bool full;
    private FormWindowState savedState;
    private Rectangle savedBounds;

    public BrowserWindow(string root) {
        dataRoot = root;
        Text = "JumpServer 应用工作台";
        Font = new Font("Microsoft YaHei UI", 9F);
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96, 96);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(620, 410);
        Size = new Size(Math.Min(1320, Screen.PrimaryScreen.WorkingArea.Width),
                        Math.Min(860, Screen.PrimaryScreen.WorkingArea.Height));
        BackColor = Color.White;
        strip.Dock = DockStyle.Top;
        strip.WrapContents = false;
        strip.AutoScroll = true;
        strip.Height = 53;
        strip.Padding = new Padding(6, 4, 0, 0);
        strip.BackColor = pale;
        tools.Dock = DockStyle.Top;
        tools.GripStyle = ToolStripGripStyle.Hidden;
        tools.RenderMode = ToolStripRenderMode.System;
        tools.BackColor = Color.White;
        tools.ForeColor = ink;
        tools.Font = Font;
        tools.AutoSize = false;
        tools.Height = 38;
        tools.Padding = new Padding(6, 3, 5, 4);
        Tool(back, "←", "后退   Alt+←", Keys.Alt | Keys.Left);
        Tool(forward, "→", "前进   Alt+→", Keys.Alt | Keys.Right);
        Tool(new ToolStripButton(), "刷新", "刷新   Ctrl+R", Keys.Control | Keys.R);
        tools.Items.Add(new ToolStripSeparator());
        location.ForeColor = Color.FromArgb(70, 96, 108);
        location.Margin = new Padding(8, 0, 0, 0);
        location.AutoSize = false;
        location.TextAlign = ContentAlignment.MiddleLeft;
        location.Overflow = ToolStripItemOverflow.Never;
        tools.Items.Add(location);
        Tool(fullscreen, "全屏", "全屏   F11", Keys.F11);
        fullscreen.Alignment = ToolStripItemAlignment.Right;
        var chrome = new ToolStripButton("使用 Chrome 打开");
        chrome.Padding = new Padding(8, 0, 8, 0);
        chrome.Alignment = ToolStripItemAlignment.Right;
        chrome.ForeColor = accent;
        chrome.ToolTipText = "用 Google Chrome 重新打开该资产的原生连接页";
        chrome.Click += delegate { LaunchChrome(); };
        tools.Items.Add(chrome);
        content.Dock = DockStyle.Fill;
        Controls.Add(content);
        Controls.Add(tools);
        Controls.Add(strip);
        tools.Resize += delegate { FitLocation(); };
        FitLocation();
        KeyPreview = true;
        KeyDown += OnShortcut;
        FormClosed += delegate {
            foreach (var tab in Tabs.ToArray()) Remove(tab, false);
            tips.Dispose();
        };
    }

    private void FitLocation() {
        int used = tools.Items.Cast<ToolStripItem>().Where(i => i != location).Sum(i => i.Width + i.Margin.Horizontal);
        location.Size = new Size(Math.Max(64, tools.ClientSize.Width - used - 48), tools.Height - 8);
    }

    private void Tool(ToolStripButton button, string title, string hint, Keys keys) {
        button.Text = title;
        button.Padding = new Padding(6, 0, 6, 0);
        button.ToolTipText = hint;
        button.Click += delegate { RunShortcut(keys); };
        tools.Items.Add(button);
    }

    private Button TabButton(string title, DockStyle dock) {
        var button = new Button { Text = title, Dock = dock, FlatStyle = FlatStyle.Flat, TabStop = false,
            UseMnemonic = false, ForeColor = ink, BackColor = Color.Transparent, AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleCenter, Cursor = Cursors.Hand };
        button.FlatAppearance.BorderSize = 0;
        button.FlatAppearance.MouseOverBackColor = Color.FromArgb(211, 229, 230);
        button.FlatAppearance.MouseDownBackColor = Color.FromArgb(190, 216, 216);
        return button;
    }

    private void AddHeader(AppTab tab) {
        string title = Regex.Replace(tab.Request.Title ?? "", @"[\p{Cc}\p{Cf}]", "").Trim();
        if (title.Length == 0) title = tab.Request.Asset;
        if (title.Length > 100) title = title.Substring(0, 100);
        if (tab.Popup) title += " · 子页";
        var host = new Uri(tab.Request.URL).Authority;
        var head = tab.Header = new Panel { Width = 176, Height = 31, Padding = new Padding(0, 2, 0, 0),
                                           Margin = new Padding(0, 0, 2, 0) };
        var name = tab.Name = TabButton(title, DockStyle.Fill);
        var close = TabButton("×", DockStyle.Right);
        close.Width = 30;
        name.TextAlign = ContentAlignment.MiddleLeft;
        name.Padding = new Padding(8, 0, 0, 0);
        tips.SetToolTip(name, title + " · " + host);
        tips.SetToolTip(close, "关闭标签   Ctrl+W");
        name.Click += delegate { SelectTab(tab); };
        close.Click += delegate { Remove(tab, true); };
        name.MouseUp += delegate(object sender, MouseEventArgs e) {
            if (e.Button == MouseButtons.Middle) Remove(tab, true);
        };
        head.Controls.Add(name);
        head.Controls.Add(close);
        strip.Controls.Add(head);
    }

    internal void SelectTab(AppTab tab) {
        if (!Tabs.Contains(tab)) return;
        if (Current != null && Current != tab) {
            Current.View.Visible = false;
            Current.Header.BackColor = pale;
            Current.Name.ForeColor = ink;
        }
        Current = tab;
        tab.Header.BackColor = Color.White;
        tab.Name.ForeColor = accent;
        strip.ScrollControlIntoView(tab.Header);
        tab.View.Visible = true;
        tab.View.BringToFront();
        if (!tab.Broken && tab.View.CoreWebView2 != null) tab.View.Focus();
        RefreshHeader();
    }

    private void RefreshHeader() {
        var tab = Current;
        if (tab == null || tab.View.IsDisposed) return;
        Text = tab.Name.Text + "  —  JumpServer 应用工作台";
        string host = new Uri(tab.Request.URL).Authority;
        var core = tab.Broken ? null : tab.View.CoreWebView2;
        back.Enabled = forward.Enabled = false;
        if (core != null && !tab.Broken) {
            try {
                back.Enabled = core.CanGoBack;
                forward.Enabled = core.CanGoForward;
                Uri u;
                if (Uri.TryCreate(core.Source, UriKind.Absolute, out u) && !String.IsNullOrEmpty(u.Host)) host = u.Authority;
            } catch (InvalidOperationException) { tab.Broken = true; }
        }
        location.Text = host + (String.IsNullOrEmpty(tab.Status) ? "" : "   ·   " + tab.Status);
        location.ToolTipText = location.Text;
    }

    internal void Remove(AppTab tab, bool closeWindow) {
        int index = Tabs.IndexOf(tab);
        if (index < 0) return;
        Tabs.RemoveAt(index);
        if (tab == Current) Current = null;
        tips.SetToolTip(tab.Name, null);
        tab.Header.Dispose();
        tab.View.Dispose();
        if (Tabs.Count == 0) {
            if (closeWindow) Close();
        } else if (Current == null && !IsDisposed && !Disposing) SelectTab(Tabs[Math.Min(index, Tabs.Count - 1)]);
    }

    internal async Task<string> Dispatch(BrowserRequest request) {
        if (request == null || !request.Valid()) return "invalid";
        if (request.Action == "close") {
            foreach (var tab in Tabs.Where(x => x.Request.Scope == request.Scope).ToArray()) Remove(tab, false);
            return Tabs.Count == 0 ? "empty" : "alive";
        }
        if (full) RunShortcut(Keys.F11);
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        if (Visible && Opacity > 0) Activate();
        if (!request.NewTab) {
            var existing = Tabs.FirstOrDefault(x => !x.Popup && !x.Broken && x.Request.Scope == request.Scope &&
                x.Request.Org == request.Org && x.Request.Asset == request.Asset);
            if (existing != null) { SelectTab(existing); return "reused"; }
        }
        try {
            var tab = await NewTab(request, null);
            return tab == null ? "cancel" : "opened";
        } catch (WebView2RuntimeNotFoundException) { return "runtime"; }
        catch (Exception) { return "error"; }
    }

    private async Task<AppTab> NewTab(BrowserRequest req, CoreWebView2Environment parent) {
        var tab = new AppTab { Request = req, View = new WebView2 { Dock = DockStyle.Fill },
                               Popup = parent != null, Status = "正在加载…" };
        Tabs.Add(tab);
        AddHeader(tab);
        content.Controls.Add(tab.View);
        SelectTab(tab);
        try {
            string dir = Path.Combine(dataRoot, "webview2", req.Scope);
            var env = parent ?? await CoreWebView2Environment.CreateAsync(null, dir, null);
            if (tab.View.IsDisposed) return null;
            await tab.View.EnsureCoreWebView2Async(env);
            if (tab.View.IsDisposed) return null;
            var core = tab.View.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsWebMessageEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            tab.View.AllowExternalDrop = false;
            // WebView2 控制器的加速键可能直接到控件，不经过窗体的 KeyPreview。
            tab.View.KeyDown += OnShortcut;
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e) {
                if (!AllowedPage(req, e.Uri)) {
                    e.Cancel = true;
                    tab.Status = "已阻止跳转到其他站点，请使用 Chrome 登录";
                } else tab.Status = "正在加载…";
                if (tab == Current) RefreshHeader();
            };
            core.LaunchingExternalUriScheme += delegate(object sender, CoreWebView2LaunchingExternalUriSchemeEventArgs e) {
                e.Cancel = true;
            };
            core.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs e) {
                if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
                tab.Status = e.IsSuccess ? "" : "加载失败 " + e.WebErrorStatus + "，请刷新或使用 Chrome";
                if (tab == Current) RefreshHeader();
            };
            core.HistoryChanged += delegate { if (tab == Current) RefreshHeader(); };
            core.NewWindowRequested += (sender, e) => Popup(tab, e);
            core.WindowCloseRequested += delegate { Later(delegate { Remove(tab, true); }); };
            core.ProcessFailed += delegate(object sender, CoreWebView2ProcessFailedEventArgs e) {
                if (e.ProcessFailedKind != CoreWebView2ProcessFailedKind.BrowserProcessExited &&
                    e.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessExited) return;
                tab.Broken = true;
                tab.Status = "页面进程已退出，请从资产树重新打开";
                if (tab == Current) RefreshHeader();
            };
            if (parent == null) core.Navigate(req.URL);
            if (tab == Current) tab.View.Focus();
            return tab;
        } catch {
            if (tab.View.IsDisposed) return null;
            Remove(tab, false);
            throw;
        }
    }

    internal static bool AllowedPage(BrowserRequest request, string target) {
        if (target == "about:blank") return true;
        Uri uri;
        var site = new Uri(request.URL);
        return Uri.TryCreate(target, UriKind.Absolute, out uri) && uri.UserInfo.Length == 0 &&
            uri.Scheme == site.Scheme && uri.IdnHost == site.IdnHost && uri.Port == site.Port;
    }

    private async void Popup(AppTab source, CoreWebView2NewWindowRequestedEventArgs e) {
        e.Handled = true;
        if (!AllowedPage(source.Request, e.Uri)) {
            source.Status = "跨站弹窗已阻止，请使用 Chrome";
            RefreshHeader();
            return;
        }
        var deferral = e.GetDeferral();
        AppTab child = null;
        try {
            child = await NewTab(source.Request, source.View.CoreWebView2.Environment);
            if (child != null && !source.View.IsDisposed) e.NewWindow = child.View.CoreWebView2;
            else if (child != null) Remove(child, true);
        } catch {
            if (child != null) Remove(child, true);
            source.Status = "无法打开子页，请使用 Chrome";
            RefreshHeader();
        } finally { deferral.Complete(); }
    }

    private void LaunchChrome() {
        if (Current == null) return;
        // 只打开原始的资产入口，不能把页面重定向中的会话参数传给外部程序。
        foreach (var folder in new[]{ Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86,
                                      Environment.SpecialFolder.LocalApplicationData }) {
            string root = Environment.GetFolderPath(folder);
            if (String.IsNullOrEmpty(root)) continue;
            string exe = Path.Combine(root, @"Google\Chrome\Application\chrome.exe");
            if (!File.Exists(exe)) continue;
            try {
                using (Process.Start(new ProcessStartInfo(exe, "\"" + Current.Request.URL + "\"") { UseShellExecute = false })) {}
                return;
            } catch (Exception) { break; }
        }
        Current.Status = "Chrome 不可用，请从资产树选择系统默认浏览器";
        RefreshHeader();
    }

    private void Later(Action action) {
        if (!IsDisposed && IsHandleCreated) BeginInvoke(action);
    }

    private void OnShortcut(object sender, KeyEventArgs e) {
        if (e.Handled || (sender is WebView2 && (Current == null || Current.View != sender))) return;
        switch (e.KeyData) {
            case Keys.Control | Keys.W: case Keys.Control | Keys.Tab: case Keys.Control | Keys.Shift | Keys.Tab:
            case Keys.Control | Keys.R: case Keys.F11: case Keys.Alt | Keys.Left: case Keys.Alt | Keys.Right:
            case Keys.Control | Keys.Oemplus: case Keys.Control | Keys.Shift | Keys.Oemplus:
            case Keys.Control | Keys.OemMinus: case Keys.Control | Keys.Add: case Keys.Control | Keys.Subtract:
            case Keys.Control | Keys.D0: case Keys.Control | Keys.NumPad0:
                e.Handled = true;
                e.SuppressKeyPress = true;
                var keys = e.KeyData;
                var target = Current;
                Later(delegate { if (target == Current) RunShortcut(keys); });
                break;
        }
    }

    internal void RunShortcut(Keys keys) {
        var tab = Current;
        if (tab == null) return;
        var core = tab.Broken ? null : tab.View.CoreWebView2;
        switch (keys) {
            case Keys.Control | Keys.W: Remove(tab, true); return;
            case Keys.Control | Keys.Tab: case Keys.Control | Keys.Shift | Keys.Tab:
                int step = (keys & Keys.Shift) != 0 ? -1 : 1;
                SelectTab(Tabs[(Tabs.IndexOf(tab) + Tabs.Count + step) % Tabs.Count]); return;
            case Keys.F11:
                if (!full) {
                    savedState = WindowState;
                    savedBounds = savedState == FormWindowState.Normal ? Bounds : RestoreBounds;
                    WindowState = FormWindowState.Normal;
                    FormBorderStyle = FormBorderStyle.None;
                    Bounds = Screen.FromControl(this).Bounds;
                } else {
                    FormBorderStyle = FormBorderStyle.Sizable;
                    Bounds = savedBounds;
                    WindowState = savedState;
                }
                full = !full;
                strip.Visible = tools.Visible = !full;
                return;
        }
        if (core == null || tab.Broken) return;
        switch (keys) {
            case Keys.Control | Keys.R: core.Reload(); break;
            case Keys.Alt | Keys.Left: if (core.CanGoBack) core.GoBack(); break;
            case Keys.Alt | Keys.Right: if (core.CanGoForward) core.GoForward(); break;
            case Keys.Control | Keys.D0: case Keys.Control | Keys.NumPad0: tab.View.ZoomFactor = 1; break;
            case Keys.Control | Keys.OemMinus: case Keys.Control | Keys.Subtract:
                tab.View.ZoomFactor = Math.Max(0.5, tab.View.ZoomFactor - 0.1); break;
            case Keys.Control | Keys.Oemplus: case Keys.Control | Keys.Shift | Keys.Oemplus: case Keys.Control | Keys.Add:
                tab.View.ZoomFactor = Math.Min(3, tab.View.ZoomFactor + 0.1); break;
        }
    }
}

internal static class BrowserProgram {
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    private static void Main() {
        // 避免非预期 UI 异常弹出阻塞对话框，父进程可在下次点击时重建窗口。
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        string root = Environment.GetEnvironmentVariable("DBX_PLUGIN_DATA_DIR");
        if (String.IsNullOrEmpty(root) || !Path.IsPathRooted(root)) return;
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new BrowserWindow(root)) {
            form.Shown += delegate {
                var reader = new Thread(delegate() { Receive(form); });
                reader.IsBackground = true;
                reader.Start();
            };
            Application.Run(form);
        }
    }

    // 即使 DBX 直接退出，父进程的管道也会断开，触发窗口回收。
    private static void Receive(BrowserWindow form) {
        var json = new JavaScriptSerializer();
        var utf8 = new UTF8Encoding(false);
        try {
            using (var input = new StreamReader(Console.OpenStandardInput(), utf8))
            using (var output = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true }) {
                string line;
                while ((line = input.ReadLine()) != null) {
                    var req = json.Deserialize<BrowserRequest>(line);
                    var task = (Task<string>)form.Invoke(new Func<Task<string>>(delegate { return form.Dispatch(req); }));
                    string result = task.GetAwaiter().GetResult();
                    output.WriteLine(result);
                    if (result == "empty") break;
                    if (result != "opened" && result != "reused" && result != "alive" &&
                        (bool)form.Invoke(new Func<bool>(delegate { return form.Tabs.Count == 0; }))) break;
                }
            }
        } catch (Exception) { /* 父进程退出或窗口已手动关闭。 */ }
        finally {
            try { form.BeginInvoke(new Action(form.Close)); } catch (InvalidOperationException) {}
        }
    }
}
