using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;

namespace ArchiveBox;

internal sealed class LocalServer
{
    private Process? process;
    private Task? reading;
    public Uri? Origin { get; private set; }
    public bool Running => process != null;
    public event Action<string,string>? Message;

    private static Process Node(string script, params string[] arguments)
    {
        var path = AppContext.BaseDirectory;
        var child = new Process {
            StartInfo = new ProcessStartInfo(Path.Combine(path, "node.exe")) {
                CreateNoWindow = true, UseShellExecute = false, WorkingDirectory = path,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8
            }
        };
        child.StartInfo.ArgumentList.Add(script);
        foreach (var value in arguments) child.StartInfo.ArgumentList.Add(value);
        child.StartInfo.Environment.Remove("NODE_OPTIONS");
        child.Start();
        return child;
    }

    public static async Task<JsonElement> Network(string command, string address = "")
    {
        using var child = Node("tailnet.mjs", command, address);
        child.StandardInput.Close();
        var error = child.StandardError.ReadToEndAsync();
        var result = await child.StandardOutput.ReadToEndAsync();
        await child.WaitForExitAsync();
        if (child.ExitCode != 0) throw new IOException("Could not check network access.");
        await error;
        return JsonSerializer.Deserialize<JsonElement>(result);
    }

    public async Task<Uri> Start(string directory, string username, string password, object sharing)
    {
        if (Origin != null) return Origin;
        if (Running) throw new InvalidOperationException("The server is starting.");
        var child = Node("server.mjs");
        process = child;
        var ready = new TaskCompletionSource<Uri>(TaskCreationOptions.RunContinuationsAsynchronously);
        reading = Read(child, ready);
        await child.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { directory, username, password, sharing }));
        return await ready.Task;
    }

    private async Task Read(Process child, TaskCompletionSource<Uri> ready)
    {
        string? error = null;
        var stderr = child.StandardError.ReadToEndAsync();
        try
        {
            while (await child.StandardOutput.ReadLineAsync() is string line)
            {
                using var json = JsonDocument.Parse(line);
                foreach (var item in json.RootElement.EnumerateObject())
                {
                    var value = item.Value.ToString();
                    if (item.Name == "ready") ready.TrySetResult(Origin = new Uri(value));
                    if (item.Name == "error") error = value;
                    Message?.Invoke(item.Name, value);
                }
            }
            await child.WaitForExitAsync();
            var details = await stderr;
            if (details.Length > 0) Message?.Invoke("log", details);
            if (child.ExitCode != 0) error ??= "The local server exited. Check the server log.";
        }
        catch (Exception e)
        {
            error = e.Message;
            if (!child.HasExited) child.Kill(true);
        }
        finally
        {
            Origin = null;
            process = null;
            child.Dispose();
            ready.TrySetException(new IOException(error ?? "Startup cancelled."));
            Message?.Invoke("exit", error ?? "");
        }
    }

    public void UpdateSharing(object sharing) => process?.StandardInput.WriteLine("sharing " + JsonSerializer.Serialize(sharing));
    public void ExportIndex() => process?.StandardInput.WriteLine("export");

    public async Task Stop()
    {
        if (process is not { } child) return;
        // Let Django stop workers and flush the final index before releasing
        // the application mutex. A second writer must never open this disk.
        try { await child.StandardInput.WriteLineAsync("stop"); }
        catch (IOException) { /* Already exiting. */ }
        if (reading != null) await reading;
    }
}
