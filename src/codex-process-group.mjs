import { execFile, spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const jobPattern = /^DevHub\.Codex\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The supervisor joins its own non-breakaway job before it creates the CLI.
// Only the supervisor holds an owning handle. No PID lookup is used to kill processes.
const native = `
using System;
using System.Collections;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class DevHubJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long ProcessTime, JobTime;
    public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint Processes;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public BasicLimits Basic;
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long User, Kernel, PeriodUser, PeriodKernel;
    public uint Faults, Total, Active, Terminated;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr OpenJobObject(uint rights, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting stats, int size, IntPtr actual);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);

  static uint Active(IntPtr job) {
    Accounting counters;
    if (!QueryInformationJobObject(job, 1, out counters, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
      throw new Win32Exception();
    return counters.Active;
  }
  public static bool Stopped(string name) {
    IntPtr job = OpenJobObject(4 /* JOB_OBJECT_QUERY */, false, name);
    if (job == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2;
    try { return Active(job) == 0; }
    finally { CloseHandle(job); }
  }
  public static int Run(string name, string exe, string args, string cwd, IDictionary environment, bool duplex) {
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero) throw new Win32Exception();
    if (Marshal.GetLastWin32Error() == 183) { CloseHandle(job); throw new InvalidOperationException("Job name already in use."); }
    var limits = new Limits();
    limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits)))) throw new Win32Exception();
    using (var self = Process.GetCurrentProcess()) {
      if (!AssignProcessToJobObject(job, self.Handle)) throw new Win32Exception();
    }
    // Loss of the DevHub server closes the writer even if its cleanup hooks cannot run.
    if (!duplex) {
      var owner = new Thread(() => { try { Console.In.Read(); } finally { Environment.Exit(125); } });
      owner.IsBackground = true;
      owner.Start();
    }
    var info = new ProcessStartInfo(exe, args) { UseShellExecute=false, CreateNoWindow=true,
      WorkingDirectory=cwd, RedirectStandardInput=true };
    info.EnvironmentVariables.Clear();
    foreach (DictionaryEntry pair in environment) info.EnvironmentVariables.Add((string)pair.Key, (string)pair.Value);
    using (var cli = Process.Start(info)) {
      if (duplex) {
        Console.Error.WriteLine("DEVHUB_JOB_CHILD " + cli.Id);
        var owner = new Thread(() => {
          try {
            var input = cli.StandardInput.BaseStream;
            var encoding = new UTF8Encoding(false);
            string line;
            while ((line = Console.In.ReadLine()) != null) {
              var bytes = encoding.GetBytes(line + "\\n");
              input.Write(bytes, 0, bytes.Length);
              input.Flush();
            }
          } catch {}
          finally { Environment.Exit(125); }
        });
        owner.IsBackground = true;
        owner.Start();
      } else cli.StandardInput.Close();
      cli.WaitForExit();
      int exit = cli.ExitCode;
      // The count includes this supervisor. Report natural success only after
      // the descendants finish. DevHub owns the return and cancellation deadlines.
      while (exit == 0 && Active(job) > 1) Thread.Sleep(50);
      return exit;
    }
    // Keep job open until kernel process teardown to preserve the exit code.
  }
}`;

const bootstrap = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\ntry {\nAdd-Type -TypeDefinition @'\n" + native + "\n'@\n";
const launchScript = bootstrap + `
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $line = [Console]::ReadLine()
  if (!$line) { exit 125 }
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
  $vars = @{}
  foreach ($entry in $request.env.PSObject.Properties) { $vars[$entry.Name] = [string]$entry.Value }
  $result = [DevHubJob]::Run($request.jobName, $request.exe, $request.args, $request.cwd, $vars, [bool]$request.duplex)
  [Environment]::Exit($result)
} catch { [Console]::Error.WriteLine('DevHub could not establish or verify its Windows process group.'); [Environment]::Exit(125) }`;

const queryScript = bootstrap + "if ([DevHubJob]::Stopped($env:DEVHUB_QUERY_JOB)) { exit 0 } else { exit 1 }\n} catch { exit 2 }";
const shell = () => join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const scriptArgs = script => ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
const shellEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(systemroot|windir|systemdrive|temp|tmp|path|userprofile|localappdata)$/i.test(key)));

function quoteArgument(value) {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
}

export function spawnCodexGroup({ executable, args, cwd, env, jobName, duplex = false }) {
  if (process.platform !== 'win32' || !validCodexJobName(jobName) || !isAbsolute(executable) || !isAbsolute(cwd)) {
    throw new Error('受管 Codex 需要可确认的 Windows 进程组和绝对路径。');
  }
  const child = spawn(shell(), scriptArgs(launchScript), { env: shellEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let started = false;
  child.stdin.on('error', () => { child.kill(); });
  child.startCodex = () => {
    if (started) return;
    started = true;
    const payload = { jobName, exe: executable, args: args.map(quoteArgument).join(' '), cwd, env, duplex };
    child.stdin.write(Buffer.from(JSON.stringify(payload)).toString('base64') + '\n');
  };
  return child;
}

export function validCodexJobName(value) {
  return typeof value === 'string' && jobPattern.test(value);
}

export async function isCodexGroupStopped(jobName) {
  if (!validCodexJobName(jobName) || process.platform !== 'win32') return false;
  try {
    await exec(shell(), scriptArgs(queryScript), { env: { ...shellEnv(), DEVHUB_QUERY_JOB: jobName }, windowsHide: true, timeout: 8000 });
    return true;
  } catch { return false; }
}
