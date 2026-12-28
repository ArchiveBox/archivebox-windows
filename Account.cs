using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace ArchiveBox;

internal sealed class Preferences
{
    public static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ArchiveBox");
    private static readonly string FileName = Path.Combine(Root, "settings.json");
    public string DirectoryPath { get; set; } = Path.Combine(Root, "Server");
    public string Address { get; set; } = "";
    public string LocalKey { get; set; } = "";
    public List<string[]> RemoteServers { get; set; } = new();
    // One protected key per server. Keep its original URL as the DPAPI
    // scope, even when a different address is in use for the same server.
    public Dictionary<string, string> RemoteKeys { get; set; } = new();
    public Dictionary<string, string> RemoteCollections { get; set; } = new();
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? RemoteKey { get; set; }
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
        if (!File.Exists(FileName)) return new();
        var settings = JsonSerializer.Deserialize<Preferences>(File.ReadAllText(FileName))!;
        // The previous single key was already protected with this exact origin.
        if (settings.RemoteKey is { Length: > 0 } && settings.Address != "")
            settings.RemoteKeys.TryAdd(settings.Address, settings.RemoteKey);
        settings.RemoteKey = null;
        foreach (var address in settings.RemoteKeys.Keys)
            if (settings.FindServer(address) == null) settings.RemoteServers.Add([address]);
        // Older versions allowed separate logins for each address. We do
        // not know whether they belong to one account: keep them separate.
        foreach (var group in settings.RemoteServers.ToArray())
        {
            if (group.Count(settings.RemoteKeys.ContainsKey) <= 1) continue;
            settings.RemoteServers.Remove(group);
            foreach (var address in group) settings.RemoteServers.Add([address]);
        }
        return settings;
    }

    public string[]? FindServer(string address) => RemoteServers.FirstOrDefault(group => group.Contains(address));

    public string[]? MatchServer(string[] addresses)
    {
        // One rescan can extend one server, never merge independent ones.
        var matches = RemoteServers.Where(group => group.Intersect(addresses).Any()).Take(2).ToArray();
        if (matches.Length > 1) throw new ArgumentException("These addresses belong to different saved servers.");
        return matches.FirstOrDefault();
    }

    public void Remember(string[] addresses)
    {
        var existing = MatchServer(addresses);
        if (existing == null) RemoteServers.Add(addresses);
        else
        {
            // A radio can be offline when the code was created. Keep prior
            // routes. New addresses must still pass the collection check.
            RemoteServers[RemoteServers.IndexOf(existing)] = existing.Union(addresses).ToArray();
        }
    }

    public Endpoint? LoginFor(string[] group)
    {
        var owner = group.SingleOrDefault(RemoteKeys.ContainsKey);
        return owner == null ? null : new Endpoint(Account.Server(owner), RemoteCollections.GetValueOrDefault(owner));
    }

    public void RememberKey(Endpoint target, string token)
    {
        var address = target.Origin.AbsoluteUri;
        var group = FindServer(address) ?? throw new InvalidOperationException("Server is no longer saved.");
        var existing = LoginFor(group);
        if (existing != null && !existing.Accepts(target)) throw new InvalidOperationException("The server identity has changed.");
        var owner = existing?.Origin.AbsoluteUri ?? address;
        // Upgrading to HTTPS permanently prevents reuse on an HTTP origin.
        var scope = target.Origin.Scheme == "https" ? address : owner;
        var encrypted = Protect(token, scope);
        RemoteKeys.Remove(owner);
        RemoteCollections.Remove(owner);
        RemoteKeys[scope] = encrypted;
        if (target.CollectionId != null) RemoteCollections[scope] = target.CollectionId;
    }

    public void Save()
    {
        File.WriteAllText(FileName + ".new", JsonSerializer.Serialize(this));
        File.Move(FileName + ".new", FileName, true);
    }

    // A local VM receives a fresh port on each boot, so its DPAPI scope
    // remains the collection directory.
    public static string Protect(string key, string server) => Convert.ToBase64String(
        ProtectedData.Protect(Encoding.UTF8.GetBytes(key), Encoding.UTF8.GetBytes(server), DataProtectionScope.CurrentUser));
    public static string Reveal(string key, string server) => Encoding.UTF8.GetString(
        ProtectedData.Unprotect(Convert.FromBase64String(key), Encoding.UTF8.GetBytes(server), DataProtectionScope.CurrentUser));
}

internal record Endpoint(Uri Origin, string? CollectionId)
{
    // Older versions without an identity can authenticate on the original
    // address only. QR contents alone never authorize a credential transfer.
    public bool Accepts(Endpoint candidate) =>
        (Origin.Scheme != "https" || candidate.Origin.Scheme == "https") &&
        (CollectionId == null ? candidate.Origin == Origin : candidate.CollectionId == CollectionId);
}

internal record Account(Uri Origin, Uri Admin, string Name, string Value, bool Secure, string Username, string? CollectionId = null)
{
    public Endpoint Endpoint => new(Origin, CollectionId);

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

    public static string[] PairingAddresses(string code)
    {
        if (!Uri.TryCreate(code, UriKind.Absolute, out var link) || link.Scheme != "archivebox" ||
            link.Authority != "connect" || link.UserInfo != "" || link.AbsolutePath is not ("" or "/") || link.Fragment != "")
            throw new ArgumentException("Scan an ArchiveBox server QR code.");
        var query = System.Web.HttpUtility.ParseQueryString(link.Query);
        if (query.Count != 1 || query.GetValues("server") is not { Length: > 0 } servers)
            throw new ArgumentException("Expected a server address.");
        var addresses = servers.Select(value => Server(value).AbsoluteUri).Distinct().ToArray();
        if (addresses.Any(address => new Uri(address).IsLoopback || new Uri(address).Host.EndsWith(".localhost")))
            throw new ArgumentException("Scan an address available on the network.");
        return addresses;
    }

    // Read only the identity published by the server. Neither shared
    // hostnames nor the cookie names baked into older Docker images are IDs.
    private static async Task<Endpoint> Probe(Uri origin, CancellationToken token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Head, new Uri(origin, "health/"));
        PrepareLocal(request);
        using var result = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
        if (result.StatusCode != HttpStatusCode.OK || !result.Headers.TryGetValues("X-ArchiveBox-Health", out var health) ||
            !health.Contains("OK")) throw new HttpRequestException("ArchiveBox is unavailable.");
        string? id = null;
        if (result.Headers.TryGetValues("X-ArchiveBox-Collection", out var values))
        {
            id = string.Join(",", values);
            if (!Regex.IsMatch(id, "^[0-9a-f]{32}$")) throw new HttpRequestException("Invalid ArchiveBox collection identity.");
        }
        return new Endpoint(origin, id);
    }

    // Race only read-only probes. A failed write is never replayed.
    public static async Task<Endpoint> Reachable(IEnumerable<string> addresses, Endpoint? login, Uri? current = null)
    {
        async Task<Endpoint?> Check(string address, CancellationToken token)
        {
            try
            {
                var origin = Server(address);
                if ((login?.Origin.Scheme == "https" || current?.Scheme == "https") && origin.Scheme != "https") return null;
                var target = await Probe(origin, token);
                return login == null || login.Accepts(target) ? target : null;
            }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException) { return null; }
        }
        if (current != null)
        {
            using var first = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            if (await Check(current.AbsoluteUri, first.Token) is { } target) return target;
        }
        using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(4));
        var checks = addresses.Where(url => url != current?.AbsoluteUri).Select(url => Check(url, cancel.Token)).ToList();
        while (checks.Count > 0)
        {
            var ready = await Task.WhenAny(checks);
            checks.Remove(ready);
            if (await ready is { } target)
            {
                cancel.Cancel();
                return target;
            }
        }
        throw new HttpRequestException("Could not verify this archive at any saved address.");
    }

    public static Uri Server(string input)
    {
        if (!Uri.TryCreate(input.Trim(), UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("http" or "https") || uri.UserInfo != "" || uri.PathAndQuery != "/" || uri.Fragment != "")
            throw new ArgumentException("Enter a server address such as https://archive.yourdomain.com.");
        return uri;
    }

    private static void PrepareLocal(HttpRequestMessage request)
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
    }

    private static async Task Verify(Endpoint target)
    {
        if (target.CollectionId == null) return;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        if (!target.Accepts(await Probe(target.Origin, deadline.Token)))
            throw new HttpRequestException("The server identity has changed.");
    }

    private static async Task<JsonElement> Request(HttpRequestMessage request, Endpoint target)
    {
        // The adapter or DNS record may have changed since selection. Verify
        // the exact destination before each credential-bearing request.
        if (request.RequestUri == null || new Uri(request.RequestUri, "/") != target.Origin)
            throw new InvalidOperationException("Invalid ArchiveBox address.");
        await Verify(target);
        PrepareLocal(request);
        using var response = await Http.SendAsync(request);
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized)
            throw new InvalidOperationException("Check your administrator credentials.");
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<string> Login(Endpoint target, string username, string password)
    {
        var origin = target.Origin;
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin,"api/v1/auth/get_api_token"))
            { Content = JsonContent.Create(new { username, password }) };
        var result = await Request(request, target);
        if (result.GetProperty("success").GetBoolean()) return result.GetProperty("token").GetString()!;
        throw new InvalidOperationException("Check your administrator username and password.");
    }

    public static async Task<(string Token, string Username)> BrowserLogin(Endpoint target, string session, string csrf, string csrfValue)
    {
        // Match Django's same-origin form submission. The embedded browser
        // session remains on its own admin origin, even when the API address
        // changes. Only an issued API key can sign in on a verified alias.
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(target.Origin, "api/v1/auth/get_api_token"))
            { Content = JsonContent.Create(new {}) };
        request.Headers.Add("Origin", target.Origin.GetLeftPart(UriPartial.Authority));
        request.Headers.Add("Cookie", session + "; " + csrf);
        request.Headers.Add("X-CSRFToken", csrfValue);
        var result = await Request(request, target);
        if (!result.GetProperty("success").GetBoolean()) throw new InvalidOperationException("Could not sign in to the ArchiveBox API.");
        return (result.GetProperty("token").GetString()!, result.GetProperty("username").GetString()!);
    }

    public static async Task<Account> Connect(Endpoint target, string token)
    {
        var origin = target.Origin;
        using var check = new HttpRequestMessage(HttpMethod.Post, new Uri(origin,"api/v1/auth/check_api_token"))
            { Content = JsonContent.Create(new { token }) };
        var user = await Request(check, target);
        if (!user.GetProperty("success").GetBoolean()) throw new InvalidOperationException("Check your API key.");
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin,"api/v1/auth/browser_session"))
            { Content = JsonContent.Create(new {}) };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        var session = await Request(request, target);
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
        if (admin.Host != origin.Host) await Verify(new Endpoint(new Uri(admin, "/"), target.CollectionId));
        return new(origin, new Uri(admin, "/"), cookie.GetProperty("name").GetString()!,
            cookie.GetProperty("value").GetString()!, secure, user.GetProperty("username").GetString()!, target.CollectionId);
    }

    public async Task<JsonElement> Progress()
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(Admin, "progress.json?poll=1&collection=1"));
        request.Headers.Add("Cookie", Name + "=" + Value);
        return await Request(request, new Endpoint(Admin, CollectionId));
    }
}
