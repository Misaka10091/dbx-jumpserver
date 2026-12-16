using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Linq;

internal static class BrowserTests {
    private static string address;
    private static int code = 1;
    private static int loads, reloads;
    private static readonly string mainScope = new string('a',64);
    private static readonly string otherScope = new string('b',64);

    private static BrowserRequest Request(string id, string scope, bool fresh) {
        return new BrowserRequest { Action = "open", Org = "org", Scope = scope, Title = id, Asset = id, NewTab = fresh,
            URL = address + "/luna/connect?login_to=" + id + "&oid=org&type=asset" };
    }

    private static void Check(bool ok, string test) {
        if (!ok) throw new InvalidOperationException("FAIL " + test);
        Console.WriteLine("PASS " + test);
    }

    private static async Task WaitFor(Func<bool> ready) {
        for (int n=0;n<300;n++) {
            if (ready()) return;
            await Task.Delay(50);
        }
        throw new TimeoutException("WebView2 navigation");
    }

    private static async Task Run(BrowserWindow f) {
        var app = Request("nacos",mainScope,false);
        Check(!BrowserWindow.AllowedPage(app,"https://elsewhere.example") &&
            !BrowserWindow.AllowedPage(app,"javascript:void(0)") &&
            !BrowserWindow.AllowedPage(app,"file:///test") &&
            BrowserWindow.AllowedPage(app,address + "/login"),"navigation policy");
        var bad = Request("x",mainScope,false);
        bad.URL += "&secret=untrusted";
        Check(await f.Dispatch(bad)=="invalid", "invalid entry rejected");
        var result = await f.Dispatch(app);
        Check(result=="opened","create WebView2 " + result);
        await WaitFor(()=> f.Current.View.CoreWebView2.DocumentTitle=="fixture");
        var first = f.Current;
        var core = first.View.CoreWebView2;
        Check(!core.Settings.AreHostObjectsAllowed && !core.Settings.IsWebMessageEnabled,"no native bridge");
        await core.ExecuteScriptAsync("window.stillHere=93; localStorage.setItem('case', 'scope-a');");
        Check(await f.Dispatch(Request("xxl", mainScope, false))=="opened", "second tab");
        await WaitFor(()=> f.Current.View.CoreWebView2.DocumentTitle=="fixture");
        Check(await f.Current.View.CoreWebView2.ExecuteScriptAsync("localStorage.getItem('case')")=="\"scope-a\"","shared profile within a connection");
        Check(await f.Dispatch(app)=="reused" && f.Current==first && f.Tabs.Count==2, "focus existing tab");
        Check(await core.ExecuteScriptAsync("window.stillHere")=="93" && loads==2, "no reload on selection");
        // 模拟 WebView2 在 WinForms 控件层派发的加速键，不向当前桌面发送任何按键。
        var keyHandler = typeof(Control).GetMethod("OnKeyDown", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        var key = new KeyEventArgs(Keys.Control | Keys.Tab);
        keyHandler.Invoke(first.View, new object[]{ key });
        await WaitFor(()=> f.Current != first);
        Check(key.Handled && f.Current != first, "WebView2 Ctrl+Tab handler");
        f.RunShortcut(Keys.Control | Keys.Shift | Keys.Tab);
        Check(f.Current == first, "Ctrl+Shift+Tab");
        f.RunShortcut(Keys.Control | Keys.Add);
        Check(first.View.ZoomFactor>1.01,"zoom in");
        f.RunShortcut(Keys.Control | Keys.D0);
        Check(Math.Abs(first.View.ZoomFactor-1)<0.01,"reset zoom");
        f.RunShortcut(Keys.F11);
        Check(f.FormBorderStyle==FormBorderStyle.None, "fullscreen");
        f.RunShortcut(Keys.F11);
        Check(f.FormBorderStyle!=FormBorderStyle.None, "restore window");
        Check(await f.Dispatch(Request("nacos",mainScope,true))=="opened" && f.Tabs.Count==3, "force new tab");
        f.RunShortcut(Keys.Control | Keys.W);
        Check(f.Tabs.Count==2 && !first.View.IsDisposed,"single-tab close");
        f.SelectTab(first);
        await core.ExecuteScriptAsync("history.pushState({}, '', '/history');");
        await WaitFor(()=> core.CanGoBack);
        f.RunShortcut(Keys.Alt | Keys.Left);
        await WaitFor(()=> core.CanGoForward && core.Source.Contains("luna/connect"));
        f.RunShortcut(Keys.Alt | Keys.Right);
        await WaitFor(()=> core.Source.EndsWith("/history"));
        Check(true,"back and forward");
        await core.ExecuteScriptAsync("window.open('/popup', '_blank');");
        await WaitFor(()=> f.Tabs.Count == 3 && f.Current.Popup && f.Current.View.CoreWebView2 != null &&
            f.Current.View.CoreWebView2.DocumentTitle=="fixture");
        Check(f.Current.View.CoreWebView2.Source.EndsWith("/popup"),"same-site popup in a tab");
        f.RunShortcut(Keys.Control | Keys.W);
        f.SelectTab(first);
        f.RunShortcut(Keys.Control | Keys.R);
        await WaitFor(()=> core.DocumentTitle == "fixture" && reloads>0);
        Check(true,"reload");
        Check(await f.Dispatch(Request("nacos",otherScope,false))=="opened", "separate identity");
        await WaitFor(()=> f.Current.View.CoreWebView2.DocumentTitle=="fixture");
        Check(await f.Current.View.CoreWebView2.ExecuteScriptAsync("localStorage.getItem('case')")=="null", "profile isolation");
        Check(await f.Dispatch(new BrowserRequest{Action="close",Scope=mainScope})=="alive" &&
            first.View.IsDisposed && f.Tabs.Count==1,"disconnect one service");
        Check(await f.Dispatch(new BrowserRequest{Action="close",Scope=otherScope})=="empty" && f.Tabs.Count==0,"last service cleanup");
        code=0;
    }

    private static async Task Serve(TcpListener listener) {
        while (true) {
            using (var client=await listener.AcceptTcpClientAsync().ConfigureAwait(false))
            using (var stream=client.GetStream())
            using (var reader=new StreamReader(stream)) {
                try {
                    string first = await reader.ReadLineAsync().ConfigureAwait(false);
                    if (first==null) continue;
                    if (first.Contains("/luna/connect?")) Interlocked.Increment(ref loads);
                    if (first.Contains("/history")) Interlocked.Increment(ref reloads);
                    while (!String.IsNullOrEmpty(await reader.ReadLineAsync().ConfigureAwait(false))) {}
                    byte[] page=Encoding.UTF8.GetBytes("<html><head><title>fixture</title></head><body>JumpServer local demo</body></html>");
                    byte[] headers=Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: " +page.Length+ "\r\n\r\n");
                    stream.Write(headers,0,headers.Length);
                    stream.Write(page,0,page.Length);
                } catch(IOException) {}
            }
        }
    }

    [STAThread]
    public static int Main() {
        var listener = new TcpListener(IPAddress.Loopback,0);
        listener.Start();
        address = "http://127.0.0.1:" + ((IPEndPoint)listener.LocalEndpoint).Port;
        var fixture = Serve(listener);
        Application.EnableVisualStyles();
        var dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,Guid.NewGuid().ToString("N"));
        using (var window = new BrowserWindow(dir) { Opacity=0, ShowInTaskbar=false }) {
            window.Shown += async delegate {
                try { await Run(window); }
                catch (Exception e) { Console.Error.WriteLine(e); }
                finally { window.Close(); }
            };
            Application.Run(window);
        }
        listener.Stop();
        GC.KeepAlive(fixture);
        return code;
    }
}
