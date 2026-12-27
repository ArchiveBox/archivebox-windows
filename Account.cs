using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;

namespace ArchiveBox;

internal sealed class Preferences
{
    public static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ArchiveBox");
    private static readonly string FileName = Path.Combine(Root, "settings.json");
    public string DirectoryPath { get; set; } = Path.Combine(Root, "Server");
    public string Address { get; set; } = "";
    public string LocalKey { get; set; } = "";
    public string RemoteKey { get; set; } = "";
    public string OpenOnLaunch { get; set; } = "";
    public bool Any { get; set; }
    public bool Tailnet { get; set; } = true;
    public bool Lan { get; set; } = true;
    public bool Wan { get; set; }
    public bool Custom { get; set; }
    public string CustomAddresses { get; set; } = "";
    public bool Tray { get; set; } = true;
    public double SidebarWidth { get; set; } = 236;

    public static Preferences Load()
    {
        Directory.CreateDirectory(Root);
        return File.Exists(FileName) ? JsonSerializer.Deserialize<Preferences>(File.ReadAllText(FileName))! : new();
    }
    public void Save()
    {
        File.WriteAllText(FileName + ".new", JsonSerializer.Serialize(this));
        File.Move(FileName + ".new", FileName, true);
    }

    // Bind the key to its server so changing the address cannot forward
    // existing credentials. A local VM receives a fresh port on each boot.
    public static string Protect(string key, string server) => Convert.ToBase64String(
        ProtectedData.Protect(Encoding.UTF8.GetBytes(key), Encoding.UTF8.GetBytes(server), DataProtectionScope.CurrentUser));
    public static string Reveal(string key, string server) => Encoding.UTF8.GetString(
        ProtectedData.Unprotect(Convert.FromBase64String(key), Encoding.UTF8.GetBytes(server), DataProtectionScope.CurrentUser));
}

internal record Account(Uri Origin, Uri Admin, string Name, string Value, bool Secure, string Username)
{
    private static readonly HttpClient Http = new(new HttpClientHandler {
        AllowAutoRedirect = false, UseCookies = false, AutomaticDecompression = DecompressionMethods.All
    });
    // Server addresses are public. Authentication always happens on the
    // receiving device and never travels in the QR, clipboard or URL.
    public static byte[] PairingCode(string[] urls)
    {
        var link = "archivebox://connect?server=" + string.Join("&server=", Array.ConvertAll(urls, Uri.EscapeDataString));
        return QRCoder.PngByteQRCodeHelper.GetQRCode(link, QRCoder.QRCodeGenerator.ECCLevel.M, 7);
    }

    public static Uri Server(string input)
    {
        if (!Uri.TryCreate(input.Trim(), UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("http" or "https") || uri.UserInfo != "" || uri.PathAndQuery != "/" || uri.Fragment != "")
            throw new ArgumentException("Enter a server address such as https://archive.yourdomain.com.");
        return uri;
    }

    private static async Task<JsonElement> Request(HttpRequestMessage request)
    {
        // The guest closes idle vsock connections independently of the
        // Windows pool. Never replay a login POST on a stale connection.
        // WebView2 resolves *.localhost internally. Native Windows DNS may
        // not, so connect directly while keeping the browser's Host header.
        var uri = request.RequestUri ?? throw new InvalidOperationException("Missing server address.");
        if (uri.Scheme == "http" && uri.Host == "archivebox.localhost")
        {
            request.Headers.Host = uri.Authority;
            request.RequestUri = uri = new UriBuilder(uri) { Host = "127.0.0.1" }.Uri;
        }
        if (uri.IsLoopback) request.Headers.ConnectionClose = true;
        using var response = await Http.SendAsync(request);
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized)
            throw new InvalidOperationException("Check your administrator credentials.");
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<string> Login(Uri origin, string username, string password)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin,"api/v1/auth/get_api_token"))
            { Content = JsonContent.Create(new { username, password }) };
        var result = await Request(request);
        if (result.GetProperty("success").GetBoolean()) return result.GetProperty("token").GetString()!;
        throw new InvalidOperationException("Check your administrator username and password.");
    }

    public static async Task<Account> Connect(Uri origin, string token)
    {
        using var check = new HttpRequestMessage(HttpMethod.Post, new Uri(origin,"api/v1/auth/check_api_token"))
            { Content = JsonContent.Create(new { token }) };
        var user = await Request(check);
        if (!user.GetProperty("success").GetBoolean()) throw new InvalidOperationException("Check your API key.");
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin,"api/v1/auth/browser_session"))
            { Content = JsonContent.Create(new {}) };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        var session = await Request(request);
        var admin = new Uri(session.GetProperty("admin_url").GetString()!);
        var cookie = session.GetProperty("cookie");
        var secure = cookie.GetProperty("secure").GetBoolean();
        var host = origin.Host;
        if (host.StartsWith("api.") || host.StartsWith("web.") || host.StartsWith("admin."))
            host = host[(host.IndexOf('.')+1)..];
        if (admin.Scheme != origin.Scheme || admin.Port != origin.Port || admin.UserInfo != "" ||
            (admin.Host != origin.Host && (origin.HostNameType != UriHostNameType.Dns || admin.Host != "admin." + host)) ||
            secure && admin.Scheme != "https" ||
            cookie.GetProperty("expires").GetDouble() <= DateTimeOffset.UtcNow.ToUnixTimeSeconds())
            throw new InvalidOperationException("The server returned an invalid admin session.");
        return new(origin, new Uri(admin, "/"), cookie.GetProperty("name").GetString()!,
            cookie.GetProperty("value").GetString()!, secure, user.GetProperty("username").GetString()!);
    }

    public async Task<JsonElement> Progress()
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(Admin, "progress.json?poll=1&collection=1"));
        request.Headers.Add("Cookie", Name + "=" + Value);
        return await Request(request);
    }
}
