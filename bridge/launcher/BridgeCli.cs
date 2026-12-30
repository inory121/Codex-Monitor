using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.ComponentModel;
using System.Runtime.InteropServices;

// A native exe is needed: Node's Windows spawn cannot directly execute a .cmd shim.
public static class BridgeCli {
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long ProcessTime, JobTime; public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet; public uint ProcessCount;
        public UIntPtr Affinity; public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters {
        public ulong ReadCount, WriteCount, OtherCount, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits Basic; public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    static IntPtr CreateChildJob() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE
        int size = Marshal.SizeOf(limits); IntPtr pointer = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(limits, pointer, false);
            if (!SetInformationJobObject(job, 9, pointer, (uint)size)) { CloseHandle(job); throw new Win32Exception(); }
        } finally { Marshal.FreeHGlobal(pointer); }
        return job;
    }
    public static void Pump(Stream source, Stream target) {
        byte[] buffer = new byte[16384]; int count;
        while ((count = source.Read(buffer, 0, buffer.Length)) > 0) {
            target.Write(buffer, 0, count); target.Flush();
        }
    }
    public static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in value) {
            if (character == '\\') { slashes++; continue; }
            if (character == '"') result.Append('\\', slashes * 2 + 1);
            else result.Append('\\', slashes);
            result.Append(character); slashes = 0;
        }
        result.Append('\\', slashes * 2); result.Append('"'); return result.ToString();
    }
    public static int Main(string[] args) {
        string stage = "settings";
        IntPtr job = IntPtr.Zero;
        try {
            string folder = AppDomain.CurrentDomain.BaseDirectory;
            var settings = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(
                File.ReadAllText(Path.Combine(folder, "bridge-settings.json")));
            var arguments = new StringBuilder(Quote(settings["hostScript"]));
            arguments.Append(" --");
            foreach (string argument in args) arguments.Append(" ").Append(Quote(argument));
            stage = "process_configuration";
            var info = new ProcessStartInfo(settings["nodePath"], arguments.ToString());
            info.UseShellExecute = false; info.CreateNoWindow = true;
            info.RedirectStandardInput = true; info.RedirectStandardOutput = true; info.RedirectStandardError = true;
            // Avoid .NET Framework's case-insensitive EnvironmentVariables dictionary:
            // Windows callers can carry both PATH and Path in the inherited block.
            Environment.SetEnvironmentVariable("COMPACTION_REAL_CODEX", settings["realCodexPath"]);
            Environment.SetEnvironmentVariable("COMPACTION_NODE_PATH", settings["nodePath"]);
            stage = "child_job"; job = CreateChildJob();
            stage = "node_start";
            using (var child = Process.Start(info)) {
                stage = "child_job_assignment";
                if (!AssignProcessToJobObject(job, child.Handle)) { child.Kill(); throw new Win32Exception(); }
                Task.Factory.StartNew(() => {
                    try { Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream); child.StandardInput.Close(); }
                    catch (IOException) { } catch (ObjectDisposedException) { }
                });
                var output = Task.Factory.StartNew(() => Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput()));
                var error = Task.Factory.StartNew(() => Pump(child.StandardError.BaseStream, Console.OpenStandardError()));
                stage = "stdio_forwarding";
                child.WaitForExit(); Task.WaitAll(output, error); return child.ExitCode;
            }
        } catch (Exception error) {
            Console.Error.WriteLine("Codex compaction launcher failed at " + stage + " (" + error.GetBaseException().GetType().Name + "). Run prepare-bridge.ps1 and check its local settings.");
            return 1;
        } finally { if (job != IntPtr.Zero) CloseHandle(job); }
    }
}
