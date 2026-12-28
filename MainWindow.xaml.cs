using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Forms = System.Windows.Forms;

namespace ArchiveBox;

public partial class MainWindow : Window
{
    private const string Snapshots = "admin/core/snapshot/grid/";
    private const string Agent = "admin/agent/";
    private const string Activity = "admin/activity/";
    private const string StartupKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private readonly Preferences settings = ArchiveBox.Preferences.Load();
    private readonly LocalServer server = new();
    private readonly Forms.NotifyIcon tray;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(5) };
    private Account? account;
    private WebView2? web;
    private bool busy, quitting, polling, exporting;
    private ulong? navigation;
    private string pending = Snapshots;
    private readonly string script = File.ReadAllText(Path.Combine(AppContext.BaseDirectory,"embedded.js"));
    private string ArchiveFolder => Path.Combine(settings.DirectoryPath,"data","archive");
    private static bool HasDisk(string folder) => File.Exists(Path.Combine(folder,"archivebox.img")) ||
        File.Exists(Path.Combine(folder,"WSL","ext4.vhdx"));
    private bool NewDisk => !HasDisk(settings.DirectoryPath);
    private bool UsingLocal => account != null && account.Origin == server.Origin;

    public MainWindow()
    {
        InitializeComponent();
        Width = Math.Min(Width, SystemParameters.WorkArea.Width);
        Height = Math.Min(Height, SystemParameters.WorkArea.Height);
        SidebarColumn.Width = new GridLength(Math.Clamp(settings.SidebarWidth, 212, 420));
        Layout.SizeChanged += (_,_) => FitSidebar();
        BuildNavigation();
        Address.Text = settings.Address;
        Address.TextChanged += (_,_) => KeyBox.Clear();
        BackgroundMode.IsChecked = settings.Tray;
        CustomAddresses.Text = settings.CustomAddresses;
        ShowSharing();
        // Coming back from the installer or signing in changes the available adapters.
        Activated += (_,_) => RefreshNetwork();
        Options.IsVisibleChanged += (_,_) => RefreshNetwork();
        using var key = Registry.CurrentUser.OpenSubKey(StartupKey);
        AutoStart.IsChecked = key?.GetValue("ArchiveBox") != null;
        server.Message += ServerMessage;
        tray = new Forms.NotifyIcon {
            Text = "ArchiveBox", Visible = true, Icon = System.Drawing.Icon.ExtractAssociatedIcon(Environment.ProcessPath!),
            ContextMenuStrip = new Forms.ContextMenuStrip()
        };
        tray.DoubleClick += (_,_) => ActivateTask("open");
        foreach (var (text, action) in new[] { ("Open ArchiveBox","open"), ("Add URLs","add"), ("Connection Settings","settings") })
            tray.ContextMenuStrip.Items.Add(text, null, (_,_) => ActivateTask(action));
        tray.ContextMenuStrip.Items.Add("Exit", null, async (_,_) => await Quit());
        timer.Tick += async (_,_) => await Poll();
        foreach (var (title, glyph, link) in new[] {
            ("iOS", "\uE8EA", "https://app.archivebox.io/"),
            ("Android", "\uE8CC", "https://android.archivebox.io/"),
            ("Mac", "\uE770", "https://app.archivebox.io/#your-server-your-choice"),
            ("Windows", "\uECA5", "https://windows.archivebox.io/"),
            ("Linux", "\uE756", "https://linux.archivebox.io/"),
            ("Docker", "\uE7B8", "https://archivebox.io/#install-compose"),
        }) {
            var content = new StackPanel();
            content.Children.Add(new TextBlock { Style = (Style)FindResource("SetupIcon"), Text = glyph, FontSize = 22 });
            content.Children.Add(new TextBlock { Text = title, TextAlignment = TextAlignment.Center, FontWeight = FontWeights.SemiBold });
            var button = new Button { Style = (Style)FindResource("SetupChoice"), Content = content };
            AutomationProperties.SetName(button, title);
            button.Click += (_,_) => Launch(new Uri(link));
            Platforms.Children.Add(button);
        }
        SelectMode(settings.OpenOnLaunch != "remote");
        if (NewDisk && settings.OpenOnLaunch == "") ShowSetup();
        UpdateState();
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref uint color, int size);

    protected override void OnSourceInitialized(EventArgs e)
    {
        base.OnSourceInitialized(e);
        UpdateColors();
        SelectPage(null);
        SystemParameters.StaticPropertyChanged += SystemChanged;
    }

    protected override void OnClosed(EventArgs e)
    {
        SystemParameters.StaticPropertyChanged -= SystemChanged;
        base.OnClosed(e);
    }

    private void SystemChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(SystemParameters.HighContrast)) UpdateColors();
    }

    private void UpdateColors()
    {
        // Let Windows keep caption buttons, snap layouts and resize behavior.
        // High contrast also needs to work when switched on while connected.
        bool contrast = SystemParameters.HighContrast;
        Resources["HeaderBrush"] = contrast ? SystemColors.WindowBrush : new SolidColorBrush(Color.FromRgb(0xA5,0x1C,0x50));
        Resources["HeaderText"] = contrast ? SystemColors.WindowTextBrush : Brushes.White;
        Resources["HeaderHover"] = contrast ? SystemColors.ControlBrush : new SolidColorBrush(Color.FromRgb(189,54,105));
        Resources["HeaderPressed"] = contrast ? SystemColors.ControlBrush : new SolidColorBrush(Color.FromRgb(130,21,62));
        Resources["SelectedFill"] = contrast ? Brushes.Transparent : new SolidColorBrush(Color.FromArgb(32,196,71,117));
        Resources["SelectedLine"] = contrast ? SystemColors.WindowTextBrush : new SolidColorBrush(Color.FromRgb(204,66,118));
        Resources["NavigationOutline"] = contrast ? SystemColors.WindowTextBrush : new SolidColorBrush(Color.FromArgb(110,196,71,117));
        if (!OperatingSystem.IsWindowsVersionAtLeast(10,0,22000)) return;
        const int DWMWA_CAPTION_COLOR = 35, DWMWA_TEXT_COLOR = 36;
        const uint DWMWA_COLOR_DEFAULT = 0xffffffff;
        var hwnd = new WindowInteropHelper(this).Handle;
        var color = ((SolidColorBrush)Resources["HeaderBrush"]).Color;
        uint caption = contrast ? DWMWA_COLOR_DEFAULT : (uint)(color.R | color.G << 8 | color.B << 16);
        uint text = contrast ? DWMWA_COLOR_DEFAULT : 0xffffff;
        DwmSetWindowAttribute(hwnd, DWMWA_CAPTION_COLOR, ref caption, sizeof(uint));
        DwmSetWindowAttribute(hwnd, DWMWA_TEXT_COLOR, ref text, sizeof(uint));
    }

    private void ShowSetup(object? sender = null, RoutedEventArgs? e = null)
    {
        SetupGuide.Visibility = Visibility.Visible;
        Options.Visibility = Visibility.Collapsed;
        Preferences.ScrollToTop();
    }

    private void ShowSavedServers()
    {
        SavedServers.SelectionChanged -= SwitchServer;
        SavedServers.Items.Clear();
        void Add(string label, string? address)
        {
            var active = address == null ? UsingLocal : account != null && settings.FindServer(address)?.Contains(account.Origin.AbsoluteUri) == true;
            var item = new ComboBoxItem { Content = label, Tag = address, IsEnabled = !active };
            AutomationProperties.SetAutomationId(item, "Switch:" + (address ?? "Localhost"));
            SavedServers.Items.Add(item);
            if (active) SavedServers.SelectedItem = item;
        }
        if (!NewDisk || server.Running) Add("Localhost", null);
        foreach (var group in settings.RemoteServers)
            Add(group.MinBy(a => a.Length)!, group[0]);
        if (SavedServers.SelectedItem == null)
        {
            SavedServers.Items.Insert(0, new ComboBoxItem {Content="Saved servers", IsEnabled=false});
            SavedServers.SelectedIndex = 0;
        }
        SavedServers.Visibility = settings.RemoteServers.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        SavedServers.SelectionChanged += SwitchServer;
    }

    private async void SwitchServer(object sender, SelectionChangedEventArgs e)
    {
        if (SavedServers.SelectedItem is not ComboBoxItem { IsEnabled:true } item) return;
        // Selecting a saved server must never submit a partly typed key.
        KeyBox.Clear();
        if (item.Tag is string address) Address.Text = address;
        SelectMode(item.Tag == null);
        await Connect(item.Tag == null);
    }

    private void SelectMode(bool local)
    {
        ShowSavedServers();
        SetupGuide.Visibility = Visibility.Collapsed;
        Options.Visibility = Visibility.Visible;
        LocalChoice.IsChecked = local;
        RemoteChoice.IsChecked = !local;
        LocalCard.Visibility = local ? Visibility.Visible : Visibility.Collapsed;
        RemoteCard.Visibility = local ? Visibility.Collapsed : Visibility.Visible;
    }

    private void SelectServer(object sender, RoutedEventArgs e)
    {
        SelectMode(sender == LocalChoice);
        Status.Text = "";
        if (sender == SetupRemote) Address.Focus();
    }
    private async void CopyAddress(object sender, RoutedEventArgs e)
    {
        if (await Ready() && account != null) Clipboard.SetText(account.Origin.AbsoluteUri);
    }
    private async void OpenAddress(object sender, RoutedEventArgs e)
    {
        if (await Ready() && account != null) Launch(account.Admin);
    }
    private void OpenActivity(object sender, RoutedEventArgs e) => Navigate(Activity);

    public async Task Start(string action)
    {
        if (action != "open") ActivateTask(action);
        if (settings.OpenOnLaunch == "local" && !NewDisk && settings.LocalKey != "")
            await Connect(true);
        else if (settings.OpenOnLaunch == "remote" && settings.FindServer(settings.Address) != null)
            await Connect(false);
    }

    public void ActivateTask(string task)
    {
        Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
        switch (task)
        {
            case "add": Navigate("add/"); break;
            case "search": Search.Focus(); Search.SelectAll(); break;
            case "activity": Navigate(Activity); break;
            case "settings": ShowPreferences(); break;
        }
    }

    private void BuildNavigation()
    {
        void Section(string text)
        {
            // Center Collection alongside the Library's 44px Folders toolbar.
            var title = new TextBlock { Text = text, FontSize = 12, LineHeight = 16, FontWeight = FontWeights.SemiBold, Margin = new Thickness(14,14,0,14) };
            title.SetResourceReference(TextBlock.ForegroundProperty, "TextFillColorSecondaryBrush");
            Navigation.Children.Add(title);
        }
        void Item(string name, string glyph, string path)
        {
            var row = new StackPanel {Orientation = Orientation.Horizontal};
            row.Children.Add(new TextBlock {Text = glyph, Width = 32, FontSize = 16,
                FontFamily = new FontFamily("Segoe Fluent Icons, Segoe MDL2 Assets"), VerticalAlignment = VerticalAlignment.Center});
            row.Children.Add(new TextBlock {Text = name});
            var button = new Button {HorizontalAlignment = HorizontalAlignment.Stretch, Content = row, Tag = path, MinHeight = 36, HorizontalContentAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0,1,0,1), Padding = new Thickness(11,4,4,4), BorderThickness = new Thickness(3,0,0,0), BorderBrush = Brushes.Transparent, Background = Brushes.Transparent};
            if (path is Agent or Snapshots)
            {
                // Align AI Agent's lower edge with the 43px progress bar.
                button.MinHeight = 40;
                button.Margin = new Thickness(0, path == Agent ? 3 : 0, 0, 0);
                // Keep icons and labels aligned with rows that reserve 3px on the left.
                button.BorderThickness = new Thickness(1);
                button.Padding = new Thickness(13,3,3,3);
            }
            AutomationProperties.SetName(button, name);
            // Preserve the existing UI Automation ID across the label change.
            AutomationProperties.SetAutomationId(button, path == Snapshots ? "Snapshots" : name.Replace(" ", ""));
            if (path == Snapshots)
            {
                button.ToolTip = "Browse snapshots";
                AutomationProperties.SetHelpText(button, "Browse snapshots");
                ToolTipService.SetShowsToolTipOnKeyboardFocus(button, false);
            }
            button.Click += (_,_) => { if (path.StartsWith("https://")) Launch(new Uri(path)); else Navigate(path); };
            Navigation.Children.Add(button);
        }
        Item("AI Agent","\uE945",Agent);
        Section("Collection");
        Item("Library","\uECA5",Snapshots);
        Item("Tags","\uE8EC","admin/core/tag/");
        Item("Domains","\uE774","admin/domains/");
        Item("Importers","\uE8B5","admin/importers/");
        Item("Scheduled Crawls","\uE787","admin/crawls/crawlschedule/");
        Item("Crawl Jobs","\uE8AB","admin/crawls/crawl/");
        Item("Logs","\uE8A5","admin/core/archiveresult/");
        Section("Admin");
        Item("Admin","\uE80F","admin/");
        Item("Users","\uE716","admin/auth/user/");
        Item("Personas","\uE77B","admin/personas/persona/");
        Item("API Keys","\uE8D7","admin/api/apitoken/");
        Item("Rules Engine","\uE8F1","admin/rules/");
        Item("Processes","\uE950","admin/machine/process/");
        Item("Machines","\uE7F4","admin/machine/machine/");
        Item("Network Interfaces","\uE968","admin/machine/networkinterface/");
        Item("Binaries","\uE756","admin/machine/binary/");
        Item("Plugins","\uEA86","admin/environment/plugins/");
        Item("Workers","\uE90F","admin/environment/workers/");
        Section("Help");
        Item("ArchiveBox Docs","\uE736","https://github.com/ArchiveBox/ArchiveBox/wiki");
        Item("Browser Extension","\uEA86","https://extension.archivebox.io/");
        Item("GitHub","\uE943","https://github.com/ArchiveBox/archivebox-windows");
        Item("Bug Reports","\uEBE8","https://github.com/ArchiveBox/archivebox-windows/issues");
        Item("Forum","\uE8F2","https://zulip.archivebox.io/");
    }

    private void SelectPage(string? path)
    {
        // The web breadcrumb bar continues across the rail. Preferences and
        // full-screen Activity have no breadcrumbs to join.
        bool header = path != null && path != Activity;
        if (header) AddBar.SetResourceReference(Panel.BackgroundProperty, "HeaderBrush");
        else AddBar.Background = Brushes.Transparent;
        AddURLs.Margin = header ? new Thickness(10,4,10,4) : new Thickness(10,12,10,0);
        AddURLs.SetResourceReference(BackgroundProperty, header ? "AddFill" : "HeaderBrush");
        AutomationProperties.SetItemStatus(AddURLs, path == "add/" ? "Selected" : "");
        ProgressPanel.SetResourceReference(BorderBrushProperty, path == Activity ? "SelectedLine" : "CardStrokeColorDefaultBrush");
        AutomationProperties.SetItemStatus(ProgressPanel, path == Activity ? "Selected" : "");
        foreach (var b in Navigation.Children.OfType<Button>().Append(SettingsButton))
        {
            bool selected = (string?)b.Tag == path;
            bool outlined = b.Tag is Agent or Snapshots;
            if (selected || outlined)
            {
                b.SetResourceReference(BackgroundProperty, selected ? "SelectedFill" : "CardBackgroundFillColorDefaultBrush");
                b.SetResourceReference(BorderBrushProperty, selected ? "SelectedLine" : "NavigationOutline");
            }
            else
            {
                b.Background = Brushes.Transparent;
                b.BorderBrush = Brushes.Transparent;
            }
            b.FontWeight = selected || outlined ? FontWeights.SemiBold : FontWeights.Normal;
            AutomationProperties.SetItemStatus(b, selected ? "Selected" : "");
        }
    }

    private void UpdateState()
    {
        Location.Text = ArchiveFolder;
        Files.IsEnabled = Directory.Exists(ArchiveFolder);
        Choose.IsEnabled = !server.Running;
        Stop.IsEnabled = server.Running;
        ExportIndex.IsEnabled = server.Origin != null && !exporting;
        Local.Content = NewDisk ? "Set up on this PC" : server.Running ? "Open server" : "Start server";
        Forget.IsEnabled = account != null || settings.OpenOnLaunch != "";
        TitleText.Text = account != null || !NewDisk ? "Connection Settings" : "Welcome to ArchiveBox";
        Intro.Visibility = TitleText.Text.StartsWith("Welcome") ? Visibility.Visible : Visibility.Collapsed;
        ConnectedCard.Visibility = account != null ? Visibility.Visible : Visibility.Collapsed;
        Identity.Text = account == null ? "" : Connection.Text + " · " + account.Username;
        CurrentAddress.Text = account?.Origin.AbsoluteUri ?? "";
        AutomationProperties.SetHelpText(Connection, CurrentAddress.Text);
        ProgressPanel.IsEnabled = account != null;
        ExportIndex.Visibility = Stop.Visibility = server.Running ? Visibility.Visible : Visibility.Collapsed;
        Files.Visibility = Files.IsEnabled ? Visibility.Visible : Visibility.Collapsed;
        Choose.Visibility = server.Running ? Visibility.Collapsed : Visibility.Visible;
        SetupGuide.IsEnabled = Options.IsEnabled = !busy;
        Busy.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        CancelBoot.Visibility = busy && server.Running && server.Origin == null ? Visibility.Visible : Visibility.Collapsed;
        Refresh.IsEnabled = External.IsEnabled = BrowserHost.IsVisible;
        Back.IsEnabled = BrowserHost.IsVisible && web?.CoreWebView2?.CanGoBack == true;
        Forward.IsEnabled = BrowserHost.IsVisible && web?.CoreWebView2?.CanGoForward == true;
    }

    private void ServerMessage(string type, string text)
    {
        switch (type)
        {
            case "networkStatus": NetworkStatus.Text = text; break;
            case "sharing": ShowListeners(text); break;
            case "status": Status.Text = text; break;
            case "warning":
            case "exported":
                exporting = false;
                ExportState.Text = type == "exported" ? $"Exported {text}" : text;
                break;
            case "log":
                if (Log.Text.Length > 50000) Log.Text = Log.Text[^25000..];
                Log.AppendText(text + Environment.NewLine);
                Log.ScrollToEnd();
                return;
            case "exit":
                exporting = false;
                ExportState.Text = "";
                NetworkStatus.Text = "";
                ShowListeners("[]");
                if (account != null && settings.OpenOnLaunch == "local") Disconnect();
                Status.Text = text.Length > 0 ? text : "Server stopped";
                break;
        }
        UpdateState();
    }

    private async Task Connect(bool local, bool login = false, Endpoint? selected = null)
    {
        if (busy) return;
        try
        {
            busy = true;
            Status.Text = "Connecting…";
            UpdateState();
            var target = selected;
            var token = local || selected != null ? "" : KeyBox.Password.Trim();
            var entered = login || token != "";
            Endpoint? owner = null;
            if (!local)
            {
                var address = selected?.Origin ?? RemoteServer();
                var group = settings.FindServer(address.AbsoluteUri) ?? [address.AbsoluteUri];
                owner = settings.LoginFor(group);
                // An explicit username/password or pasted key is for the
                // address in the form. Only a saved login may use an alias.
                target ??= await Account.Reachable(entered ? [address.AbsoluteUri] : group, owner, address);
                if (owner != null)
                {
                    if (!owner.Accepts(target)) throw new InvalidOperationException("The server identity has changed.");
                    var scope = owner.Origin.AbsoluteUri;
                    if (!entered) token = ArchiveBox.Preferences.Reveal(settings.RemoteKeys[scope], scope);
                }
            }
            var username = "";
            var password = "";
            if (login || (local && settings.LocalKey == ""))
            {
                var dialog = new Login(this, local && NewDisk, local ? "this PC" : target!.Origin.Authority);
                if (dialog.ShowDialog() != true) return;
                username = dialog.Username.Text.Trim();
                password = dialog.Password.Password;
                dialog.Password.Clear();
            }
            if (local)
            {
                if (settings.LocalKey != "")
                    token = ArchiveBox.Preferences.Reveal(settings.LocalKey, settings.DirectoryPath);
                target = new Endpoint(await server.Start(settings.DirectoryPath,username,password,Sharing), null);
            }
            if ((local && token == "") || login) token = await Account.Login(target!, username,password);
            var origin = target!.Origin;
            var next = token == "" ? new Account(origin,origin,"","",false,"Guest",target.CollectionId)
                                   : await Account.Connect(target,token);
            if (quitting) return;
            Disconnect();
            await CreateBrowser(next);
            account = next;
            if (local) settings.LocalKey = ArchiveBox.Preferences.Protect(token, settings.DirectoryPath);
            else
            {
                if (settings.FindServer(origin.AbsoluteUri) == null) settings.Remember([origin.AbsoluteUri]);
                // Pin an old, origin-only key after its first verified sign-in.
                if (token != "" && (entered || owner?.CollectionId == null || owner.Origin.Scheme != origin.Scheme))
                    settings.RememberKey(target, token);
                Address.Text = settings.Address = origin.AbsoluteUri;
                KeyBox.Clear();
            }
            settings.OpenOnLaunch = local ? "local" : "remote";
            settings.Save();
            SelectMode(local);
            Connection.Text = "Connected";
            Dot.Fill = Brushes.ForestGreen;
            Status.Text = "";
            Navigate(token == "" && pending == Snapshots ? "public/" : pending);
            pending = Snapshots;
            timer.Start();
            if (token != "") _ = Poll();
        }
        catch (Exception ex)
        {
            if (local && ex is InvalidOperationException && ex.Message == "Check your API key.")
            {
                settings.LocalKey = "";
                settings.Save();
            }
            ShowPreferences();
            Status.Text = ex is System.Net.Http.HttpRequestException ? ex.GetBaseException().Message : ex.Message;
        }
        finally { busy = false; UpdateState(); }
    }

    private static async Task<CoreWebView2> StartBrowser(WebView2 view)
    {
        // InPrivate partitions are unique per connection. Reusing history or
        // cookies across two local loopback ports would mix administrator sessions.
        var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(ArchiveBox.Preferences.Root, "WebView2"),
            new CoreWebView2EnvironmentOptions { ScrollBarStyle = CoreWebView2ScrollbarStyle.FluentOverlay });
        var options = environment.CreateCoreWebView2ControllerOptions();
        options.IsInPrivateModeEnabled = true;
        options.ProfileName = "ArchiveBox" + Guid.NewGuid().ToString("N");
        await view.EnsureCoreWebView2Async(environment, options);
        view.CoreWebView2.Settings.AreHostObjectsAllowed = false;
        return view.CoreWebView2;
    }

    private async Task CreateBrowser(Account session)
    {
        web = new WebView2();
        BrowserHost.Child = web;
        var core = await StartBrowser(web);
        core.Settings.IsWebMessageEnabled = false;
        core.Settings.UserAgent += " ArchiveBoxNative/Windows";
        if (session.Name != "")
        {
            var manager = core.CookieManager;
            var cookie = manager.CreateCookie(session.Name, session.Value, session.Admin.Host, "/");
            cookie.IsHttpOnly = true;
            cookie.IsSecure = session.Secure;
            cookie.SameSite = CoreWebView2CookieSameSiteKind.Lax;
            manager.AddOrUpdateCookie(cookie);
        }
        bool Internal(Uri uri) => uri.UserInfo == "" &&
            (uri.GetLeftPart(UriPartial.Authority) == session.Admin.GetLeftPart(UriPartial.Authority) ||
             uri.GetLeftPart(UriPartial.Authority) == session.Origin.GetLeftPart(UriPartial.Authority));
        core.NavigationStarting += (_,e) => {
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)) { e.Cancel = true; return; }
            if (Internal(uri))
            {
                navigation = e.NavigationId;
                // File drops and links navigate inside WebView2 without a
                // sidebar click. Keep the selected destination in sync.
                var path = uri.AbsolutePath.TrimStart('/');
                if (path == "admin/core/snapshot/" || path.StartsWith("web/")) path = Snapshots;
                SelectPage(path);
                return;
            }
            e.Cancel = true;
            if (e.IsUserInitiated) Launch(uri);
        };
        core.NewWindowRequested += (_,e) => {
            e.Handled = true;
            if (!e.IsUserInitiated || !Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)) return;
            if (Internal(uri)) core.Navigate(uri.AbsoluteUri); else Launch(uri);
        };
        core.HistoryChanged += (_,_) => UpdateState();
        // Register local preview reuse before the first snapshot loads.
        await core.AddScriptToExecuteOnDocumentCreatedAsync(script);
        web.AllowExternalDrop = true;
        core.NavigationCompleted += async (_,e) => {
            if (web?.CoreWebView2 == core && navigation == e.NavigationId)
            {
                navigation = null;
                // The Library takes over editing and may add search parameters
                // while streaming. Preserve a newer draft typed during the load.
                if (e.IsSuccess && e.HttpStatusCode is >= 200 and < 300 && Search.Text.Length > 0 &&
                    new Uri(core.Source) is { AbsolutePath: "/admin/core/snapshot/" } page &&
                    System.Web.HttpUtility.ParseQueryString(page.Query)["q"] == Search.Text.Trim())
                    Search.Clear();
                if (e.IsSuccess && e.HttpStatusCode == 200 && account is { Name: "" } guest)
                    await SaveBrowserLogin(core, guest);
            }
            if (!e.IsSuccess && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled && web?.CoreWebView2 == core)
            {
                // A failed navigation may have submitted a form. Reconnect
                // to the library without ever replaying the original request.
                if (!await Ready() || web?.CoreWebView2 != core) return;
                ShowPreferences();
                Status.Text = "Could not load this page. " + e.WebErrorStatus;
            }
        };
    }

    private async Task SaveBrowserLogin(CoreWebView2 core, Account guest)
    {
        // Only the active private WebView may exchange its own admin login.
        // Never expose API keys to JavaScript or copy a session to a peer.
        if (!Uri.TryCreate(core.Source, UriKind.Absolute, out var page) ||
            page.GetLeftPart(UriPartial.Authority) != guest.Admin.GetLeftPart(UriPartial.Authority)) return;
        try
        {
            var cookies = await core.CookieManager.GetCookiesAsync(guest.Admin.AbsoluteUri);
            const string prefix = "archivebox_sessionid_";
            var session = cookies.FirstOrDefault(c => c.Name.StartsWith(prefix, StringComparison.Ordinal) &&
                c.Domain == guest.Admin.Host && c.IsHttpOnly && c.Value.Length > 0);
            if (session == null || session.IsSecure && guest.Admin.Scheme != "https") return;
            var csrf = cookies.FirstOrDefault(c => c.Name == "archivebox_csrftoken_" + session.Name[prefix.Length..] &&
                c.Domain == session.Domain && c.Value.Length > 0);
            if (csrf == null || web?.CoreWebView2 != core || account != guest) return;
            var result = await Account.BrowserLogin(guest.Endpoint, $"{session.Name}={session.Value}", $"{csrf.Name}={csrf.Value}", csrf.Value);
            if (web?.CoreWebView2 != core || account != guest) return;
            settings.RememberKey(guest.Endpoint, result.Token);
            settings.Save();
            account = guest with { Name=session.Name, Value=session.Value, Secure=session.IsSecure, Username=result.Username };
            UpdateState();
        }
        catch (Exception error)
        {
            if (account == guest) Status.Text = error.Message;
        }
    }

    private async Task Poll()
    {
        // A hidden sidebar has no readers. Let the guest use that CPU
        // for the active capture while the window is in the system tray.
        // Let the guest deliver the form and its scripts before requesting
        // another progress sample, especially during a file drop into Add.
        if (!IsVisible || WindowState == WindowState.Minimized || navigation != null || polling || account is not { } current) return;
        polling = true;
        try
        {
            if (current.Name == "")
            {
                await Ready();
                return;
            }
            var start = Stopwatch.StartNew();
            var data = await current.Progress();
            if (account != current) return;
            var active = data.GetProperty("crawls_active").GetInt32();
            Summary.Text = active == 1 ? "1 active crawl" : $"{active:N0} active crawls";
            Crawl.Visibility = Visibility.Collapsed;
            if (data.TryGetProperty("active_crawls", out var crawls))
            {
                foreach (var job in crawls.EnumerateArray())
                {
                    Crawl.Text = job.GetProperty("label").GetString();
                    Crawl.ToolTip = Crawl.Text;
                    Crawl.Visibility = Visibility.Visible;
                    if (job.GetProperty("status").GetString() == "started") break;
                }
            }
            // The server samples collection totals less often than crawl status.
            // Keep the last complete sample until a new one is available.
            if (data.TryGetProperty("collection",out var counts) && counts.ValueKind == System.Text.Json.JsonValueKind.Object)
            {
                var size = (double)counts.GetProperty("bytes").GetInt64();
                var units = new[] {"B", "KB", "MB", "GB", "TB", "PB"};
                var i = 0;
                while (size >= 1000 && i < units.Length-1) { size /= 1000; i++; }
                Collection.Text = $"{counts.GetProperty("snapshots").GetInt32():N0} snapshots · {size:0.#} {units[i]}";
                CollectionRow.Visibility = Visibility.Visible;
            }
            Connection.Text = "Connected";
            Dot.Fill = Brushes.ForestGreen;
            Latency.Text = $"{start.ElapsedMilliseconds} ms";
            AutomationProperties.SetHelpText(ProgressPanel, $"{Summary.Text}. {Collection.Text}. {Connection.Text}. {Latency.Text}");
            UpdateState();
        }
        catch (Exception ex)
        {
            if (account != current || !await Ready()) return;
            Connection.Text = "Unavailable";
            Dot.Fill = Brushes.Firebrick;
            Latency.Text = "";
            AutomationProperties.SetHelpText(ProgressPanel, ex.Message);
            UpdateState();
        }
        finally { polling = false; }
    }

    // The tray, jump list, clipboard, drop and sidebar routes all end up
    // here. Keep one active origin until it becomes unreachable. New browser
    // profiles prevent cookies, form history and credentials crossing hosts.
    private async Task<bool> Ready(string path = Snapshots)
    {
        if (busy || account is not { } current || UsingLocal ||
            settings.FindServer(current.Origin.AbsoluteUri) is not { Length: > 1 } group) return true;
        try
        {
            var next = await Account.Reachable(group, settings.LoginFor(group), current.Origin);
            if (busy || current != account) return false;
            if (next.Origin == current.Origin)
            {
                if (current.Name == "")
                {
                    Connection.Text = "Connected";
                    Dot.Fill = Brushes.ForestGreen;
                }
                return true;
            }
            pending = path;
            await Connect(false, selected:next);
        }
        catch (System.Net.Http.HttpRequestException ex)
        {
            if (account == current)
            {
                Status.Text = ex.Message;
                Connection.Text = "Unavailable";
                Dot.Fill = Brushes.Firebrick;
            }
        }
        return false;
    }

    private async void Navigate(string path)
    {
        if (!await Ready(path)) return;
        if (account == null || web?.CoreWebView2 == null)
        {
            pending = path;
            ShowPreferences();
            if (!busy) Status.Text = "Connect to your archive to continue.";
            return;
        }
        Preferences.Visibility = Visibility.Collapsed;
        BrowserHost.Visibility = Visibility.Visible;
        SelectPage(path.StartsWith("add/") ? "add/" : path);
        web.CoreWebView2.Navigate(new Uri(account.Admin,path).AbsoluteUri);
        UpdateState();
    }

    private void ShowPreferences()
    {
        BrowserHost.Visibility = Visibility.Collapsed;
        Preferences.Visibility = Visibility.Visible;
        SelectMode(LocalChoice.IsChecked == true);
        Preferences.ScrollToTop();
        SelectPage(null);
        UpdateState();
    }

    private void Disconnect()
    {
        timer.Stop();
        account = null;
        var previous = web;
        web = null;
        navigation = null;
        BrowserHost.Child = null;
        previous?.Dispose();
        Summary.Text = "Activity unavailable";
        Collection.Text = "";
        CollectionRow.Visibility = Visibility.Collapsed;
        Dot.Fill = Brushes.Gray;
        Connection.Text = "Disconnected";
        Latency.Text = "";
        Crawl.Visibility = Visibility.Collapsed;
        ShowPreferences();
    }

    private async void StartLocal(object sender, RoutedEventArgs e)
    {
        SelectMode(true);
        if (UsingLocal) Navigate(Snapshots); else await Connect(true);
    }
    private async void ConnectRemote(object sender, RoutedEventArgs e)
    {
        if (Address.Text.Trim().StartsWith("archivebox://", StringComparison.OrdinalIgnoreCase))
            await AddServer(Address.Text.Trim());
        else await Connect(false);
    }
    private async void RemoteLogin(object sender, RoutedEventArgs e) => await Connect(false, true);
    private async void StopLocal(object sender, RoutedEventArgs e)
    {
        busy = true;
        if (UsingLocal) Disconnect();
        if (settings.OpenOnLaunch == "local") settings.OpenOnLaunch = "";
        settings.Save();
        Status.Text = "Stopping ArchiveBox…";
        UpdateState();
        await server.Stop();
        busy = false;
        UpdateState();
    }
    private void SignOut(object sender, RoutedEventArgs e)
    {
        if (settings.OpenOnLaunch == "local") settings.LocalKey = "";
        else if (settings.OpenOnLaunch == "remote" && settings.FindServer(settings.Address) is { } group)
        {
            foreach (var address in group)
            {
                settings.RemoteKeys.Remove(address);
                settings.RemoteCollections.Remove(address);
            }
            settings.RemoteServers.Remove(group);
        }
        settings.OpenOnLaunch = "";
        settings.Save();
        KeyBox.Clear();
        Status.Text = "Signed out";
        Disconnect();
    }
    private static readonly string TailscaleFolder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale");
    private bool refreshing, hasTailnet;
    private void ShowSharing()
    {
        // While Any is selected the individual boxes remain available.
        // Unchecking Any directly restores the previous selection.
        Any.IsChecked = settings.Any;
        Tailnet.IsEnabled = hasTailnet;
        Tailnet.IsChecked = !settings.Any && hasTailnet && settings.Tailnet;
        Lan.IsChecked = !settings.Any && settings.Lan;
        Wan.IsChecked = !settings.Any && settings.Wan;
        Custom.IsChecked = !settings.Any && settings.Custom;
        CustomSettings.Visibility = settings.Custom && !settings.Any ? Visibility.Visible : Visibility.Collapsed;
    }

    private object Sharing => new {
        any = settings.Any, tailnet = settings.Tailnet, lan = settings.Lan, wan = settings.Wan,
        custom = settings.Custom ? settings.CustomAddresses : ""
    };

    private string[] sharedUrls = Array.Empty<string>();
    private Window? pairingDialog;

    private void ShowListeners(string json)
    {
        using var response = System.Text.Json.JsonDocument.Parse(json);
        var entries = response.RootElement.EnumerateArray();
        // Loopback only points back to the scanning phone. Present usable
        // addresses in order of preference, starting with the local network.
        var urls = entries.Where(e => e.TryGetProperty("url", out var url) && url.GetString() != "")
            .OrderBy(e => e.GetProperty("network").GetString() switch { "lan" => 0, "tailnet" => 1, "wan" => 3, _ => 2 })
            .Select(e => e.GetProperty("url").GetString()!)
            .Where(url => !new Uri(url).IsLoopback).ToArray();
        if (!urls.SequenceEqual(sharedUrls))
        {
            pairingDialog?.Close();
            Addresses.ItemsSource = sharedUrls = urls;
            SharingLinks.Visibility = urls.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        var errors = entries.Where(e => e.TryGetProperty("error", out _)).Select(e => e.GetProperty("error").GetString());
        if (errors.Any()) NetworkStatus.Text = string.Join(Environment.NewLine, errors);
    }

    private async void RefreshNetwork()
    {
        if (!Options.IsVisible || refreshing) return;
        refreshing = true;
        try
        {
            var result = await LocalServer.Network("status");
            var devices = result.EnumerateArray();
            bool Available(string name) => devices.Any(i => i.GetProperty("network").GetString() == name);
            hasTailnet = Available("tailnet");
            ShowSharing();
            Guide.Visibility = hasTailnet ? Visibility.Collapsed : Visibility.Visible;
            TailscaleApp.Visibility = !hasTailnet && File.Exists(Path.Combine(TailscaleFolder, "tailscale-ipn.exe"))
                ? Visibility.Visible : Visibility.Collapsed;
            Lan.Visibility = Available("lan") ? Visibility.Visible : Visibility.Collapsed;
            Wan.Visibility = Available("wan") ? Visibility.Visible : Visibility.Collapsed;
            CustomAddresses.ToolTip = string.Join(", ", devices.Select(i => i.GetProperty("ip").GetString()));
        }
        catch (Exception error) { NetworkStatus.Text = error.Message; }
        finally { refreshing = false; }
    }

    private void OpenTailscale(object sender, RoutedEventArgs e)
    {
        var client = Path.Combine(TailscaleFolder, "tailscale-ipn.exe");
        try
        {
            if (File.Exists(client)) Process.Start(new ProcessStartInfo(client) { UseShellExecute=true });
            else Launch(new Uri("https://tailscale.com/download/windows"));
        }
        catch (Win32Exception error) { NetworkStatus.Text = error.Message; }
    }

    private void TailscaleGuide(object sender, RoutedEventArgs e) => Launch(new Uri("https://tailscale.com/docs/install/windows"));

    private Uri RemoteServer()
    {
        var input = Address.Text.Trim();
        if (input.Length > 0 && !input.Contains("://"))
            input = "http://" + input + (input.Contains(':') ? "" : ":5797");
        return Account.Server(input);
    }

    private async void FindServers(object sender, RoutedEventArgs e)
    {
        Discover.IsEnabled = false;
        DiscoveryStatus.Text = "Looking for servers…";
        Servers.Children.Clear();
        try
        {
            // A remote tailnet host can be entered by its MagicDNS name.
            var address = string.IsNullOrWhiteSpace(Address.Text) ? "" : RemoteServer().AbsoluteUri;
            var result = await LocalServer.Network("discover", address);
            foreach (var item in result.EnumerateArray())
            {
                var url = Account.Server(item.GetString()!).AbsoluteUri;
                var button = new Button { Content=url, Margin=new Thickness(0,6,8,0) };
                button.Click += (_,_) => { Address.Text = url; KeyBox.Focus(); };
                Servers.Children.Add(button);
            }
            DiscoveryStatus.Text = Servers.Children.Count == 0 ? "Enter a server address or Tailscale name." : "Choose a server.";
        }
        catch (Exception error) { DiscoveryStatus.Text = error.Message; }
        finally { Discover.IsEnabled = true; }
    }

    private void ApplyAddresses(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        e.Handled = true;
        SetSharing(sender, e);
    }

    private void SetSharing(object sender, RoutedEventArgs e)
    {
        if (sender == Any) settings.Any = Any.IsChecked == true;
        else
        {
            if (sender == CustomAddresses && settings.Any) return;
            if (hasTailnet || settings.Any) settings.Tailnet = Tailnet.IsChecked == true;
            settings.Any = false;
            settings.Lan = Lan.IsChecked == true;
            settings.Wan = Wan.IsChecked == true;
            settings.Custom = Custom.IsChecked == true;
        }
        ShowSharing();
        var ips = CustomAddresses.Text.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        // Normalize IPv6 for comparison with the OS interface list. Never
        // convert a wildcard into a listener on all current and future NICs.
        var invalid = ips.FirstOrDefault(ip => !System.Net.IPAddress.TryParse(ip, out var address)
            || address.Equals(System.Net.IPAddress.Any) || address.Equals(System.Net.IPAddress.IPv6Any));
        settings.CustomAddresses = invalid == null ? string.Join(",", ips.Select(ip => System.Net.IPAddress.Parse(ip).ToString()).Distinct()) : "";
        settings.Save();
        AddressError.Text = settings.Custom && invalid != null ? $"Invalid IP address: {invalid}" : "";
        if (server.Running) server.UpdateSharing(Sharing);
    }

    private void CopyNetwork(object sender, RoutedEventArgs e) => Clipboard.SetText((string)((Button)sender).DataContext);

    private void ShowPairingCode(object sender, RoutedEventArgs e)
    {
        if (sharedUrls.Length == 0) return;
        byte[] bytes;
        try { bytes = Account.PairingCode(sharedUrls); }
        catch (QRCoder.Exceptions.DataTooLongException)
        {
            NetworkStatus.Text = "Too many addresses for a QR code.";
            return;
        }
        using var stream = new MemoryStream(bytes);
        var code = new System.Windows.Media.Imaging.BitmapImage();
        code.BeginInit();
        code.StreamSource = stream;
        code.CacheOption = System.Windows.Media.Imaging.BitmapCacheOption.OnLoad;
        code.EndInit();
        var image = new Image {Source=code, Width=300, Height=300};
        RenderOptions.SetBitmapScalingMode(image, BitmapScalingMode.NearestNeighbor);
        const string title = "ArchiveBox QR code";
        AutomationProperties.SetName(image, title);
        AutomationProperties.SetAutomationId(image, "GuestQRImage");
        var content = new StackPanel();
        content.Children.Add(image);
        content.Children.Add(new TextBlock { Text="Scan with your phone’s camera to connect.", HorizontalAlignment=HorizontalAlignment.Center, Margin=new Thickness(12,0,12,6) });
        var dialog = new Window {Owner=this, Title=title, Content=content,
            WindowStartupLocation=WindowStartupLocation.CenterOwner, SizeToContent=SizeToContent.WidthAndHeight,
            ResizeMode=ResizeMode.NoResize};
        dialog.PreviewKeyDown += (_, keyEvent) => { if (keyEvent.Key == Key.Escape) dialog.Close(); };
        // Never leave a stale code visible after an interface disappears.
        pairingDialog = dialog;
        try { dialog.ShowDialog(); }
        finally { pairingDialog = null; }
    }

    private void Export(object sender, RoutedEventArgs e)
    {
        exporting = true;
        ExportState.Text = "Exporting index.sqlite3…";
        UpdateState();
        server.ExportIndex();
    }
    private void ToggleLog(object sender, RoutedEventArgs e)
    {
        Log.Visibility = Log.IsVisible ? Visibility.Collapsed : Visibility.Visible;
        if (Log.IsVisible) { Log.Focus(); Log.ScrollToEnd(); }
    }
    private void PickFolder(object sender, RoutedEventArgs e)
    {
        var picker = new OpenFolderDialog {Title = "Choose an ArchiveBox server folder"};
        if (picker.ShowDialog() != true || picker.FolderName == settings.DirectoryPath) return;
        if (Directory.EnumerateFileSystemEntries(picker.FolderName).Any() && !HasDisk(picker.FolderName))
        {
            Status.Text = "Choose an empty folder or a folder with an ArchiveBox VM.";
            return;
        }
        settings.DirectoryPath = picker.FolderName;
        settings.LocalKey = "";
        if (settings.OpenOnLaunch == "local") settings.OpenOnLaunch = "";
        settings.Save();
        UpdateState();
    }
    private void ShowFiles(object sender, RoutedEventArgs e) => Process.Start(new ProcessStartInfo(ArchiveFolder) {UseShellExecute=true});
    private void SaveOptions(object sender, RoutedEventArgs e) { settings.Tray = BackgroundMode.IsChecked == true; settings.Save(); }
    private void SetStartup(object sender, RoutedEventArgs e)
    {
        using var key = Registry.CurrentUser.CreateSubKey(StartupKey);
        if (AutoStart.IsChecked == true) key.SetValue("ArchiveBox", $"\"{Environment.ProcessPath}\"");
        else key.DeleteValue("ArchiveBox",false);
    }
    private static void Launch(Uri uri)
    {
        if (uri.Scheme is "https" or "http" && uri.Host != "" && uri.UserInfo == "")
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri){UseShellExecute=true});
    }
    private async void OpenPage(object sender, RoutedEventArgs e) { if (await Ready() && web?.Source != null) Launch(web.Source); }
    private void Settings(object sender, RoutedEventArgs e) => ShowPreferences();
    private void AddPage(object sender, RoutedEventArgs e) => Navigate("add/");
    private void Toggle(object sender, RoutedEventArgs e)
    {
        bool hide = Rail.Visibility == Visibility.Visible;
        Rail.Visibility = hide ? Visibility.Collapsed : Visibility.Visible;
        SidebarToggle.ToolTip = hide ? "Show sidebar (Ctrl+M)" : "Hide sidebar (Ctrl+M)";
        FitSidebar();
    }

    private void FitSidebar()
    {
        // Clamp the rendered width only. Collapsing or snapping the window to
        // a narrow desktop region must preserve the user's preferred width.
        bool visible = Rail.Visibility == Visibility.Visible;
        SidebarColumn.MinWidth = visible ? 212 : 0;
        SidebarColumn.MaxWidth = visible ? Math.Clamp(Layout.ActualWidth - 420, 212, 420) : 0;
    }

    private void SidebarKeyUp(object sender, KeyEventArgs e)
    {
        if (e.Key is Key.Left or Key.Right) SaveSidebarWidth(sender, e);
    }

    private void SaveSidebarWidth(object sender, RoutedEventArgs e)
    {
        if (SidebarColumn.Width.Value == settings.SidebarWidth) return;
        settings.SidebarWidth = SidebarColumn.Width.Value;
        settings.Save();
    }
    private async void GoBack(object sender, RoutedEventArgs e) { if (await Ready() && Back.IsEnabled) web!.GoBack(); }
    private async void GoForward(object sender, RoutedEventArgs e) { if (await Ready() && Forward.IsEnabled) web!.GoForward(); }
    private async void Reload(object sender, RoutedEventArgs e) { if (await Ready() && Refresh.IsEnabled) web!.Reload(); }
    private void SearchKey(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        Navigate("admin/core/snapshot/?q=" + Uri.EscapeDataString(Search.Text.Trim()));
        e.Handled = true;
    }
    private void AddLinks(string text)
    {
        var links = text.Split((char[]?)null,StringSplitOptions.RemoveEmptyEntries)
            .Where(s => Uri.TryCreate(s,UriKind.Absolute,out var uri) && uri.Scheme is "https" or "http");
        var urls = string.Join("\n",links);
        if (urls.Length == 0) { MessageBox.Show(this,"Copy an HTTP or HTTPS link first.","Add URLs"); return; }
        Navigate("add/?url=" + Uri.EscapeDataString(urls));
    }
    private void PasteLinks(object sender, RoutedEventArgs e)
    {
        try { AddLinks(Clipboard.GetText()); }
        catch (System.Runtime.InteropServices.COMException ex) { Status.Text = ex.Message; }
    }
    private void DragLink(object sender, DragEventArgs e)
    {
        if (!e.Data.GetDataPresent(DataFormats.UnicodeText)) return;
        e.Effects = DragDropEffects.Copy;
        e.Handled = true;
    }
    private void DropLink(object sender, DragEventArgs e)
    {
        if (e.Data.GetData(DataFormats.UnicodeText) is string text) AddLinks(text);
    }
    private async void FindInPage(Key key)
    {
        if (web?.CoreWebView2 is not { } core || !BrowserHost.IsVisible) return;
        try
        {
            // Give the native Edge bar focus even when the shortcut came
            // from Search Archive or a sidebar button.
            web.Focus();
            var find = core.Find;
            if (key == Key.F3 && find.MatchCount > 0)
            {
                if (Keyboard.Modifiers == ModifierKeys.Shift) find.FindPrevious();
                else find.FindNext();
                return;
            }
            var options = core.Environment.CreateFindOptions();
            options.FindTerm = "";
            await find.StartAsync(options);
        }
        catch (Exception ex) when (ex is COMException or InvalidOperationException or NotImplementedException)
        {
            Status.Text = ex.Message;
        }
    }

    private void Shortcut(object sender, KeyEventArgs e)
    {
        switch (Keyboard.Modifiers, e.Key == Key.System ? e.SystemKey : e.Key)
        {
            // Inside WebView2, leave Ctrl+F, F3 and Escape to the browser.
            case (ModifierKeys.Control, Key.F):
            case (ModifierKeys.None or ModifierKeys.Shift, Key.F3):
                if (!BrowserHost.IsVisible || web?.IsKeyboardFocusWithin != false) return;
                FindInPage(e.Key);
                break;
            case (ModifierKeys.Control, Key.S or Key.K):
                // WebView2 forwards accelerators synchronously from its HWND.
                // Consume the key now, then move focus once Edge has returned.
                Dispatcher.InvokeAsync(() => ActivateTask("search"));
                break;
            case (ModifierKeys.Control, Key.N):
                Dispatcher.InvokeAsync(() => Navigate("add/"));
                break;
            case (ModifierKeys.Control, Key.M): Toggle(sender,e); break;
            case (ModifierKeys.Control, Key.OemComma): ShowPreferences(); break;
            case (ModifierKeys.Control | ModifierKeys.Shift, Key.V): PasteLinks(sender,e); break;
            case (ModifierKeys.Alt, Key.Left): GoBack(sender,e); break;
            case (ModifierKeys.Alt, Key.Right): GoForward(sender,e); break;
            case (ModifierKeys.None, Key.F5): Reload(sender,e); break;
            default: return;
        }
        e.Handled = true;
    }

    private async void ClosingWindow(object? sender, CancelEventArgs e)
    {
        if (quitting && !server.Running) return;
        e.Cancel = true;
        if (settings.Tray) Hide(); else await Quit();
    }
    private async Task Quit()
    {
        if (quitting) return;
        quitting = true;
        tray.Visible = false;
        tray.Dispose();
        Hide();
        await server.Stop();
        Application.Current.Shutdown();
    }
}
