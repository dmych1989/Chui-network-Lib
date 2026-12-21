using System.Diagnostics;
using System.Net.Http;
using System.Net.Sockets;

namespace ChuiLauncher;

static class Program
{
    [STAThread]
    static void Main()
    {
        using var mutex = new Mutex(true, "ChuiLauncherTrayMutex", out bool created);
        if (!created)
        {
            // 已有实例在跑：通知它重新亮出托盘图标（保证“每次启动必显托盘”），然后本实例退出
            try
            {
                using var ev = EventWaitHandle.OpenExisting(TrayContext.TrayPingEventName);
                ev.Set();
            }
            catch { }
            return;
        }
        ApplicationConfiguration.Initialize();
        Application.Run(new TrayContext());
    }
}

/// <summary>纯托盘启动器：启动后常驻右下角托盘，右键菜单完成所有操作。</summary>
class TrayContext : ApplicationContext
{
    private const int Port = 25678;
    public const string TrayPingEventName = "ChuiLauncherTrayPing";
    private readonly NotifyIcon tray;
    private readonly ToolStripMenuItem miLanToggle;
    private readonly ToolStripMenuItem miLanUrl;
    private readonly System.Windows.Forms.Timer timer;
    private readonly string appDir;
    private readonly EventWaitHandle trayPing;
    private volatile bool trayPingReceived;
    private Process server;
    private bool lanOn;
    private string lanUrl = "";
    private static readonly HttpClient http = new() { Timeout = TimeSpan.FromSeconds(3) };

    public TrayContext()
    {
        appDir = ResolveAppDir();

        var menu = new ContextMenuStrip();
        menu.Items.Add("🖥  打开主界面", null, (_, _) => OpenBrowser());
        menu.Items.Add("🔄  重启服务", null, (_, _) => RestartServer());
        menu.Items.Add(new ToolStripSeparator());
        miLanToggle = new ToolStripMenuItem("🌐  局域网访问：检测中…");
        miLanToggle.Click += (_, _) => ToggleLan();
        menu.Items.Add(miLanToggle);
        miLanUrl = new ToolStripMenuItem("📋  局域网地址：检测中…");
        miLanUrl.Click += (_, _) => CopyLanUrl();
        menu.Items.Add(miLanUrl);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("❌  退出", null, (_, _) => ExitApp());

        tray = new NotifyIcon
        {
            Icon = LoadLogoIcon(),
            Text = "Chui 素材管理",
            ContextMenuStrip = menu,
            Visible = true
        };
        tray.DoubleClick += (_, _) => OpenBrowser();

        timer = new System.Windows.Forms.Timer { Interval = 3000 };
        timer.Tick += (_, _) =>
        {
            if (trayPingReceived)
            {
                trayPingReceived = false;
                tray.Visible = true;
                tray.ShowBalloonTip(2500, "Chui 素材管理", "程序已在运行，托盘图标已重新显示。", ToolTipIcon.Info);
            }
            RefreshLanInfo();
        };
        timer.Start();

        // 二次启动“点亮托盘”信号：别的实例启动时让我们重新显示托盘图标
        try
        {
            trayPing = new EventWaitHandle(false, EventResetMode.AutoReset, TrayPingEventName);
            ThreadPool.RegisterWaitForSingleObject(trayPing, (_, _) => trayPingReceived = true, null, -1, false);
        }
        catch { }

        StartServer();
        RefreshLanInfo();
        tray.ShowBalloonTip(2500, "Chui 素材管理", "服务已在后台启动，图标常驻右下角托盘。", ToolTipIcon.Info);
    }

    // ---------- 服务管理 ----------
    private string FindNode()
    {
        var bundled = Path.Combine(appDir, "runtime", "node.exe");
        return File.Exists(bundled) ? bundled : "node";
    }

    private void StartServer()
    {
        if (server != null && !server.HasExited) return;
        KillOrphanServers();
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = FindNode(),
                Arguments = $"\"{Path.Combine(appDir, "src", "server.js")}\"",
                WorkingDirectory = Path.Combine(appDir, "src"),
                UseShellExecute = false,
                CreateNoWindow = true
            };
            server = Process.Start(psi);
        }
        catch { }
    }

    /// <summary>
    /// 清掉不是本启动器拉起的服务进程（例如经命令行/自动化直接启动的 node.exe，会带出控制台黑框）。
    /// 保证“每次启动”后只有一个隐藏的 node 服务、桌面上不残留黑框，且托盘退出时真正关掉服务。
    /// </summary>
    private void KillOrphanServers()
    {
        var bundled = Path.Combine(appDir, "runtime", "node.exe");
        foreach (var p in Process.GetProcessesByName("node"))
        {
            try
            {
                if (server != null && !server.HasExited && p.Id == server.Id) continue;
                string exe = null;
                try { exe = p.MainModule?.FileName; } catch { }
                if (exe != null && string.Equals(exe, bundled, StringComparison.OrdinalIgnoreCase)) p.Kill(true);
            }
            catch { }
            finally { try { p.Dispose(); } catch { } }
        }
    }

    private void StopServer()
    {
        try { if (server != null && !server.HasExited) server.Kill(true); } catch { }
        server = null;
    }

    private void RestartServer()
    {
        StopServer();
        StartServer();
        tray.ShowBalloonTip(2000, "Chui 素材管理", "服务正在重启…", ToolTipIcon.Info);
    }

    private static bool PortReady()
    {
        try
        {
            using var c = new TcpClient();
            c.Connect("127.0.0.1", Port);
            return true;
        }
        catch { return false; }
    }

    // ---------- 局域网访问 ----------
    private async void RefreshLanInfo()
    {
        try
        {
            var json = await http.GetStringAsync($"http://127.0.0.1:{Port}/api/network");
            lanOn = json.Contains("\"lanEnabled\":true");
            var urls = System.Text.RegularExpressions.Regex.Matches(json, "http://[0-9.]+:\\d+");
            lanUrl = urls.Count > 0 ? urls[0].Value : $"http://127.0.0.1:{Port}";
            miLanToggle.Text = lanOn ? "🌐  局域网访问：已开启（点击关闭）" : "🌐  局域网访问：已关闭（点击开启）";
            miLanUrl.Text = $"📋  复制局域网地址：{(lanOn ? lanUrl : "（未开启）")}";
        }
        catch
        {
            miLanToggle.Text = "🌐  局域网访问：服务未运行";
            miLanUrl.Text = "📋  复制局域网地址：（服务未运行）";
        }
    }

    private async void ToggleLan()
    {
        try
        {
            var body = new StringContent(lanOn ? "{\"network\":{\"lanEnabled\":false}}" : "{\"network\":{\"lanEnabled\":true}}", System.Text.Encoding.UTF8, "application/json");
            await http.PostAsync($"http://127.0.0.1:{Port}/api/settings", body);
            await Task.Delay(300);
            RefreshLanInfo();
            tray.ShowBalloonTip(2000, "Chui 素材管理", lanOn ? "局域网访问已开启（只读模式）" : "局域网访问已关闭", ToolTipIcon.Info);
        }
        catch
        {
            tray.ShowBalloonTip(2000, "Chui 素材管理", "操作失败，服务可能未运行", ToolTipIcon.Warning);
        }
    }

    private void CopyLanUrl()
    {
        if (!lanOn) { tray.ShowBalloonTip(2000, "Chui 素材管理", "局域网访问未开启，请先点击上方开关开启", ToolTipIcon.Warning); return; }
        try
        {
            Clipboard.SetText(lanUrl);
            tray.ShowBalloonTip(2000, "Chui 素材管理", $"已复制：{lanUrl}", ToolTipIcon.Info);
        }
        catch { }
    }

    // ---------- 其他 ----------
    private Icon LoadLogoIcon()
    {
        try
        {
            var p = Path.Combine(appDir, "Logo.ico");
            if (File.Exists(p)) return new Icon(p);
        }
        catch { }
        return SystemIcons.Application;
    }

    private void OpenBrowser()
    {
        try { Process.Start(new ProcessStartInfo($"http://127.0.0.1:{Port}") { UseShellExecute = true }); } catch { }
    }

    private void ExitApp()
    {
        StopServer();
        KillOrphanServers();
        tray.Visible = false;
        tray.Dispose();
        ExitThread();
    }

    private static string ResolveAppDir()
    {
        var dir = AppContext.BaseDirectory;
        if (File.Exists(Path.Combine(dir, "src", "server.js"))) return dir;
        var parent = Directory.GetParent(dir)?.FullName;
        if (parent != null && File.Exists(Path.Combine(parent, "src", "server.js"))) return parent;
        return dir;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { StopServer(); try { trayPing?.Dispose(); } catch { } tray.Dispose(); }
        base.Dispose(disposing);
    }
}
