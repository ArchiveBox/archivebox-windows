using System;
using System.IO;
using System.IO.Pipes;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Shell;

namespace ArchiveBox;

public partial class App : Application
{
    // All launch surfaces must share one writer to the collection disk.
    private const string Name = "ArchiveBox.Windows";
    private readonly Mutex instance = new(false, @"Local\" + Name);

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        var action = e.Args.Length == 1 ? e.Args[0] : "open";
        try
        {
            if (!instance.WaitOne(0))
            {
                using var client = new NamedPipeClientStream(".", Name, PipeDirection.Out);
                try
                {
                    await client.ConnectAsync(3000);
                    using var writer = new StreamWriter(client);
                    await writer.WriteLineAsync(action);
                }
                catch (Exception ex) { MessageBox.Show(ex.Message, "ArchiveBox"); }
                Shutdown();
                return;
            }
        }
        catch (AbandonedMutexException) { /* The previous owner exited unexpectedly. */ }
        var window = new MainWindow();
        MainWindow = window;
        window.Show();
        _ = Listen(window);
        var list = new JumpList();
        foreach (var (label, task) in new[] { ("Add URLs","add"), ("Search Archive","search"), ("Activity","activity") })
            list.JumpItems.Add(new JumpTask { Title = label, ApplicationPath = Environment.ProcessPath, Arguments = task });
        JumpList.SetJumpList(this, list);
        await window.Start(action);
    }

    private static async Task Listen(MainWindow window)
    {
        while (true)
        {
            using var pipe = new NamedPipeServerStream(Name, PipeDirection.In, 1,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            await pipe.WaitForConnectionAsync();
            using var reader = new StreamReader(pipe);
            try { window.ActivateTask(await reader.ReadLineAsync() ?? "open"); }
            catch (IOException) { /* The second invocation closed before writing. */ }
        }
    }
}
