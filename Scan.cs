using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Input;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace ArchiveBox;

public partial class MainWindow
{
    // Give the camera its own browser profile. An archive or a remote
    // server must never have the scanner's camera or message permissions.
    private async void ScanCode(object sender, RoutedEventArgs e)
    {
        const string scanner = "https://scan.archivebox.invalid/index.html";
        using var preview = new WebView2 { AllowExternalDrop = false };
        var dialog = new Window {
            Owner=this, Title="Scan QR code", Content=preview, Width=620, Height=490,
            WindowStartupLocation=WindowStartupLocation.CenterOwner
        };
        dialog.PreviewKeyDown += (_, key) => { if (key.Key == Key.Escape) dialog.Close(); };
        string? link = null;
        dialog.Loaded += async (_,_) => {
            try
            {
                var core = await StartBrowser(preview);
                if (!dialog.IsVisible) return;
                core.SetVirtualHostNameToFolderMapping("scan.archivebox.invalid", Path.Combine(AppContext.BaseDirectory,"scanner"),
                    CoreWebView2HostResourceAccessKind.Deny);
                core.NavigationStarting += (_,args) => args.Cancel = args.Uri != scanner;
                core.NewWindowRequested += (_,args) => args.Handled = true;
                core.PermissionRequested += (_,args) => {
                    args.SavesInProfile = false;
                    args.State = args.PermissionKind == CoreWebView2PermissionKind.Camera &&
                        core.Source == scanner && new Uri(args.Uri).GetLeftPart(UriPartial.Authority) == "https://scan.archivebox.invalid"
                        ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
                };
                core.WebMessageReceived += (_,args) => {
                    if (args.Source != scanner) return;
                    link = args.TryGetWebMessageAsString();
                    Dispatcher.InvokeAsync(dialog.Close);
                };
                core.Navigate(scanner);
            }
            catch (Exception error)
            {
                if (!dialog.IsVisible) return;
                DiscoveryStatus.Text = error.Message;
                dialog.Close();
            }
        };
        dialog.ShowDialog();
        if (link != null) await AddServer(link);
    }

    private async Task AddServer(string link)
    {
        try
        {
            var addresses = Account.PairingAddresses(link);
            var existing = settings.MatchServer(addresses);
            if (existing != null && existing.Any(settings.RemoteKeys.ContainsKey))
            {
                var additions = addresses.Except(existing).ToArray();
                if (additions.Length > 0 && MessageBox.Show(this,
                    $"Add these addresses to {existing.MinBy(a => a.Length)}?\n\n" + string.Join("\n", additions),
                    "Update saved server", MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes) return;
            }
            settings.Remember(addresses);
            settings.Save();
            KeyBox.Clear();
            Address.Text = addresses[0];
            ShowSavedServers();
            await Connect(false);
        }
        catch (Exception error) { DiscoveryStatus.Text = error.Message; }
    }
}
