using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Threading;
using Forms = System.Windows.Forms;
using Json = System.Collections.Generic.Dictionary<string, object>;

class PanelApp {
    readonly string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ".."));
    readonly Window window;
    readonly Forms.NotifyIcon icon;
    readonly HttpClient http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false }) {
        Timeout = TimeSpan.FromSeconds(5), MaxResponseContentBufferSize = 1024 * 1024
    };
    string origin, instance, dataFolder;
    bool running, exiting, changing, polling, blocked, databaseDown;
    DateTime nextDetails;
    readonly DispatcherTimer timer = new DispatcherTimer();

    Button Btn(string name) { return (Button)window.FindName(name); }
    void ShowText(string name, object value) {
        var label = (TextBlock)window.FindName(name);
        string text = Convert.ToString(value);
        if (String.IsNullOrEmpty(text)) text = "—";
        if (label.Text != text) label.Text = text;
    }
    void Notice(string text) {
        ShowText("Notice", text);
        ((TextBlock)window.FindName("Notice")).Visibility = String.IsNullOrEmpty(text) ? Visibility.Collapsed : Visibility.Visible;
    }
    void Show() {
        window.Show();
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        window.Activate();
    }
    void Open(string path) {
        try { Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); }
        catch (Exception ex) { Notice(ex.Message); }
    }
    string Log { get { return Path.Combine(root, ".runtime", "desktop.log"); } }
    PanelApp() {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Panel.xaml"))
            window = (Window)XamlReader.Load(stream);
        window.MaxHeight = SystemParameters.WorkArea.Height;
        dataFolder = Path.Combine(root, "data");
        icon = new Forms.NotifyIcon { Icon = System.Drawing.Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location),
            Text = "Appofasistis", Visible = true, ContextMenuStrip = new Forms.ContextMenuStrip() };
        icon.ContextMenuStrip.Items.Add("Show Appofasistis", null, delegate { Show(); });
        icon.ContextMenuStrip.Items.Add("Exit control panel", null, delegate { exiting = true; window.Close(); });
        icon.MouseClick += (s, e) => { if (e.Button == Forms.MouseButtons.Left) Show(); };
        window.Closing += (s, e) => {
            if (!exiting && (running || changing)) {
                e.Cancel = true;
                window.Hide();
                icon.ShowBalloonTip(2500, "Appofasistis", "The panel is in the tray. Click its icon to reopen it.", Forms.ToolTipIcon.Info);
            }
        };
        window.Closed += delegate { timer.Stop(); icon.Dispose(); http.Dispose(); };
        Btn("Tray").Click += delegate { window.Hide(); };
        Btn("Laws").Click += delegate { Open(origin + "/"); };
        Btn("AI").Click += delegate { Open(origin + "/laws/ai/"); };
        Btn("Folder").Click += delegate { Open(dataFolder); };
        Btn("Logs").Click += delegate { Open(Log); };
        Btn("Start").Click += async delegate { await Change(true); };
        Btn("Stop").Click += async delegate { await Change(false); };
        timer.Interval = TimeSpan.FromSeconds(3);
        timer.Tick += async delegate { await Refresh(); };
        window.Loaded += async delegate {
            if (origin != null) return;
            try {
                int port = Int32.Parse(await Helper("--port"));
                if (port < 1 || port > 65535) throw new Exception("Invalid INTERNAL_API_PORT in .env");
                origin = "http://127.0.0.1:" + port;
                ShowText("Address", origin);
                await Refresh();
                if (Environment.GetCommandLineArgs().Contains("--start") && (!running || databaseDown) && !blocked) await Change(true);
                timer.Start();
            } catch (Exception ex) { Notice(ex.Message); ShowText("State", "Setup required"); }
        };
    }

    Task<string> Helper(string args) {
        return Task.Run(() => {
            var info = new ProcessStartInfo("node.exe", "scripts/desktop.js " + args) {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardError = true, RedirectStandardOutput = true
            };
            using (var process = Process.Start(info)) {
                var errors = process.StandardError.ReadToEndAsync();
                var result = process.StandardOutput.ReadToEnd();
                process.WaitForExit();
                if (process.ExitCode != 0) throw new Exception(errors.Result.Trim());
                return result.Trim();
            }
        });
    }

    async Task<Json> Read(string url) {
        try {
            var text = await http.GetStringAsync(url);
            return new JavaScriptSerializer().Deserialize<Json>(text);
        } catch { return null; }
    }
    static string Value(Json data, string key) {
        return data != null && data.ContainsKey(key) ? Convert.ToString(data[key]) : "";
    }
    static string Count(Json data, string key) {
        int n;
        return Int32.TryParse(Value(data, key), out n) ? n.ToString("N0", CultureInfo.InvariantCulture) : "—";
    }
    void Controls() {
        Btn("Start").Content = running && databaseDown ? "Repair database" : "▶   Start";
        Btn("Start").IsEnabled = !changing && (!running || databaseDown) && !blocked;
        Btn("Stop").IsEnabled = !changing && running && !blocked && instance != null;
        Btn("AI").IsEnabled = Btn("Laws").IsEnabled = running && !changing;
        Btn("Logs").IsEnabled = File.Exists(Log);
        Btn("Folder").IsEnabled = Directory.Exists(dataFolder);
    }
    void State(string state, string color) {
        ShowText("State", state);
        icon.Text = "Appofasistis · " + state;
        ((System.Windows.Shapes.Ellipse)window.FindName("Dot")).Fill =
            (Brush)new BrushConverter().ConvertFromString(color);
    }

    async Task Refresh() {
        if (polling || changing) return;
        polling = true;
        try {
            var health = await Read(origin + "/health");
            if (changing) return;
            running = Value(health, "service") == "appofasistis" && Value(health, "ok") == "True";
            var details = running && health.ContainsKey("desktop") ? health["desktop"] as Json : null;
            var old = instance;
            instance = null;
            Guid key;
            if (Guid.TryParseExact(Value(details, "instance"), "D", out key)) instance = key.ToString();
            blocked = Value(details, "busy") == "True" || (health != null && !running);
            State(running ? "Server running" : blocked ? "Port in use" : "Server stopped", running ? "#41A36E" : "#899990");
            if (running && details == null) Notice("Older server running. Restart the server once to enable desktop controls.");
            else if (blocked) Notice(running ? "Stop is unavailable while work is in progress." : "Check INTERNAL_API_PORT in .env.");
            else if (running || old != instance) Notice("");
            Controls();
            ShowText("Updated", "Last checked at " + DateTime.Now.ToString("HH:mm:ss"));
            ShowText("ProcessId", details == null ? "Process details" : "Node.js   ·   PID " + Value(details, "pid"));
            if (details == null) {
                ShowText("Started", running ? "Local server" : "No active server");
                foreach (var name in new[] {"Memory", "Uptime", "Tasks", "Worker", "Review"}) ShowText(name, null);
                ShowText("Queue", "No review data");
            }
            if (details != null) {
                var elapsed = TimeSpan.FromSeconds(Convert.ToDouble(details["uptime"]));
                ShowText("Uptime", (elapsed.Days > 0 ? elapsed.Days + "d " : "") + elapsed.ToString(@"hh\:mm\:ss"));
                ShowText("Started", "Started " + DateTime.Now.Subtract(elapsed).ToString("dd MMM yyyy, HH:mm"));
                ShowText("Memory", Count(details, "memory") + " MB");
                ShowText("Tasks", Value(details, "tasks") + " / " + Value(details, "capacity"));
                ShowText("Worker", Value(details, "worker"));
                var review = details["review"] as Json;
                ShowText("Review", CultureInfo.InvariantCulture.TextInfo.ToTitleCase(Value(review, "status")));
                ShowText("Queue", review != null && review.ContainsKey("checked")
                    ? Count(review,"checked") + " checked   ·   " + Count(review,"pending") + " queued" : "No library pass in progress");
            }
            if (!running) {
                nextDetails = DateTime.MinValue;
                ShowText("Graph", "Unverified");
                ShowText("Model", "Unverified");
                return;
            }
            if (old == instance && DateTime.UtcNow < nextDetails) return;
            nextDetails = DateTime.UtcNow.AddSeconds(12);
            var library = Read(origin + "/api/laws/status");
            var models = Read("http://127.0.0.1:11434/api/tags");
            await Task.WhenAll(library, models);
            if (changing) return;
            var status = library.Result;
            var stats = status != null && status.ContainsKey("stats") ? status["stats"] as Json : null;
            databaseDown = stats == null;
            ShowText("Graph", stats == null ? "Unavailable" : "Connected");
            if (stats != null) {
                if (details == null && status.ContainsKey("worker")) {
                    var worker = status["worker"] as Json;
                    ShowText("Worker", Value(worker, "connected") == "True" ? "Connected" : "Offline");
                }
                if (Directory.Exists(Value(status,"dataDirectory"))) dataFolder = Value(status,"dataDirectory");
                ShowText("LawCount", Count(stats, "laws"));
                ShowText("Articles", Count(stats, "articles"));
                ShowText("Paragraphs", Count(stats, "paragraphs"));
                ShowText("References", Count(stats, "references"));
                ShowText("CountTime", "Counts as of " + DateTime.Now.ToString("HH:mm:ss"));
            }
            var tags = models.Result;
            var list = tags != null && tags.ContainsKey("models") ? tags["models"] as System.Collections.IEnumerable : null;
            bool available = list != null && list.OfType<Json>().Any(m => Value(m,"name") == "qwen3.5:4b-q4_K_M");
            ShowText("Model", available ? "Available" : tags == null ? "Offline" : "Missing");
            Controls();
        } catch (Exception ex) { Notice(ex.Message); }
        finally { polling = false; }
    }

    async Task Change(bool start) {
        if (changing || (!start && instance == null)) return;
        changing = true;
        Controls();
        Notice("");
        State(start ? "Starting server…" : "Stopping server…", "#C5964E");
        string error = null;
        try {
            while (polling) await Task.Delay(80);
            if (start) await Helper("--start");
            else {
                string request = Path.Combine(root, ".runtime", "stop-" + instance);
                using (File.Create(request)) {}
                for (int i = 0; i < 30; i++) {
                    await Task.Delay(400);
                    if (await Read(origin + "/health") == null) break;
                    if (i == 29) error = "Server still running. Check for active work before stopping.";
                }
            }
        } catch (Exception ex) { error = ex.Message; }
        changing = false;
        nextDetails = DateTime.MinValue;
        await Refresh();
        if (error != null) Notice(error);
    }

    [STAThread]
    static void Main() {
        bool first;
        using (var activate = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\Appofasistis.Desktop", out first)) {
            if (!first) { activate.Set(); return; }
            var app = new Application();
            var panel = new PanelApp();
            var listener = ThreadPool.RegisterWaitForSingleObject(activate,
                delegate { panel.window.Dispatcher.BeginInvoke(new Action(panel.Show)); }, null, -1, false);
            app.Run(panel.window);
            listener.Unregister(null);
        }
    }
}
