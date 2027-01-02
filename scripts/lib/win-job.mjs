/**
 * Windows: every process a test starts goes into one Job Object, and the test ends only processes
 * the job proves are its own. A pid alone proves nothing: Windows gives an ended process's pid to
 * the next one at once.
 *
 * useJob() starts a holder (Windows PowerShell) that creates a named job, which allows no
 * breakaway and ends its members when its last handle closes, and puts this process in it, so
 * every process it starts from then on, and theirs, is a member. endInJob() opens each candidate,
 * asks the job whether that very process handle is a member, and ends it through the same handle
 * only if so; any other process is listed as "left" and never touched. A process started by a
 * service (a scheduled task, WMI's Win32_Process.Create) is outside the job: the test reports it,
 * it does not end it.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SOURCE = `
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class MaJob {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string name);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, uint len, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr proc, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PE { public uint dwSize, cntUsage, pid; public IntPtr heap; public uint module, threads, parent; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe; }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint p);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PE e);
  const uint JOB_ALL = 0x1F001F, KILL_ON_JOB_CLOSE = 0x2000;
  const uint SET_QUOTA_TERMINATE = 0x0101, END_ACCESS = 0x00101001; // TERMINATE | QUERY_LIMITED_INFORMATION | SYNCHRONIZE

  /** Creates the job (no breakaway, members end when it closes) and puts process pid in it. */
  public static IntPtr Create(string name, int pid) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, name);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed: " + Marshal.GetLastWin32Error());
    if (Marshal.GetLastWin32Error() == 183) throw new Exception("a job named " + name + " already exists");
    IntPtr info = Marshal.AllocHGlobal(144);
    try {
      for (int i = 0; i < 144; i++) Marshal.WriteByte(info, i, 0);
      Marshal.WriteInt32(info, 16, (int)KILL_ON_JOB_CLOSE); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
      if (!SetInformationJobObject(job, 9, info, 144)) throw new Exception("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(info); }
    IntPtr p = OpenProcess(SET_QUOTA_TERMINATE, false, pid);
    if (p == IntPtr.Zero) throw new Exception("OpenProcess " + pid + " failed: " + Marshal.GetLastWin32Error());
    try { if (!AssignProcessToJobObject(job, p)) throw new Exception("AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error()); }
    finally { CloseHandle(p); }
    return job;
  }

  static IntPtr Open(string name) {
    IntPtr job = OpenJobObjectW(JOB_ALL, false, name);
    if (job == IntPtr.Zero) throw new Exception("OpenJobObject " + name + " failed: " + Marshal.GetLastWin32Error());
    return job;
  }

  static List<int> Members(IntPtr job) {
    int size = 8 + 8 * 4096; IntPtr buf = Marshal.AllocHGlobal(size); var list = new List<int>();
    try {
      if (!QueryInformationJobObject(job, 3, buf, (uint)size, IntPtr.Zero)) throw new Exception("QueryInformationJobObject failed: " + Marshal.GetLastWin32Error());
      int n = Marshal.ReadInt32(buf, 4);
      for (int i = 0; i < n; i++) list.Add((int)Marshal.ReadInt64(buf, 8 + 8 * i));
    } finally { Marshal.FreeHGlobal(buf); }
    return list;
  }

  static Dictionary<int, int> Parents() {
    var map = new Dictionary<int, int>(); IntPtr h = CreateToolhelp32Snapshot(2, 0);
    var e = new PE(); e.dwSize = (uint)Marshal.SizeOf(typeof(PE));
    for (bool ok = Process32FirstW(h, ref e); ok; ok = Process32NextW(h, ref e)) map[(int)e.pid] = (int)e.parent;
    CloseHandle(h); return map;
  }

  /**
   * Ends each of pids (every member when pids is null; with tree, root and the members under it)
   * that the job holds, but keep, the caller and the caller's children (its console host).
   * One line per process: "ended pid", "left pid" (not in the job: untouched) or "gone pid".
   */
  public static string End(string name, int[] pids, int tree, int[] keep, int self) {
    IntPtr job = Open(name);
    var sb = new StringBuilder();
    try {
      var parents = Parents();
      var skip = new Dictionary<int, bool>(); foreach (int k in keep) skip[k] = true; skip[self] = true;
      foreach (var kv in parents) if (kv.Value == self) skip[kv.Key] = true;
      var targets = new List<int>();
      if (tree > 0) {
        var members = new Dictionary<int, bool>(); foreach (int k in Members(job)) members[k] = true;
        targets.Add(tree);
        foreach (int m in members.Keys) {
          // Up the parent chain through members only: a pid outside the job proves nothing.
          for (int p = m, i = 0; i < 64 && members.ContainsKey(p) && parents.ContainsKey(p); p = parents[p], i++)
            if (parents[p] == tree) { targets.Add(m); break; }
        }
      } else targets.AddRange(pids ?? Members(job).ToArray());
      foreach (int pid in targets) {
        if (skip.ContainsKey(pid)) continue;
        IntPtr h = OpenProcess(END_ACCESS, false, pid);
        if (h == IntPtr.Zero) { sb.Append("gone ").Append(pid).Append('\\n'); continue; }
        try {
          bool member;
          if (IsProcessInJob(h, job, out member) && member) {
            TerminateProcess(h, 1); WaitForSingleObject(h, 5000);
            sb.Append("ended ").Append(pid).Append('\\n');
          } else sb.Append("left ").Append(pid).Append('\\n');
        } finally { CloseHandle(h); }
      }
    } finally { CloseHandle(job); }
    return sb.ToString();
  }

  /** Each member of the job but the caller, as "pid<TAB>parent pid" lines. */
  public static string List(string name, int self) {
    IntPtr job = Open(name); var sb = new StringBuilder();
    try {
      var parents = Parents();
      foreach (int m in Members(job)) if (m != self) sb.Append(m).Append('\\t').Append(parents.ContainsKey(m) ? parents[m] : 0).Append('\\n');
    } finally { CloseHandle(job); }
    return sb.ToString();
  }

  /** The pids that are not members of the job (a process that got out, or another program's). */
  public static string Outside(string name, int[] pids) {
    IntPtr job = Open(name); var sb = new StringBuilder();
    try {
      foreach (int pid in pids) {
        IntPtr h = OpenProcess(END_ACCESS, false, pid);
        if (h == IntPtr.Zero) continue;
        try { bool member; if (IsProcessInJob(h, job, out member) && !member) sb.Append(pid).Append('\\n'); } finally { CloseHandle(h); }
      }
    } finally { CloseHandle(job); }
    return sb.ToString();
  }
}`;

let job = null;
let seq = 0;
const PS = ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-Command"];

/**
 * Puts this process in a new Job Object (Windows only; call it before starting any process).
 * The holder, one PowerShell for the whole run, keeps the job open and answers the cleanup's
 * requests (files in its folder), so no cleanup starts a PowerShell of its own. When this process
 * has ended it ends what is left in the job and exits. Returns the job's name; throws when the job
 * cannot be made, so a test never runs outside it.
 */
export async function useJob() {
  if (process.platform !== "win32" || job) return job?.name ?? null;
  const dir = mkdtempSync(join(tmpdir(), "ma-job-"));
  const name = `ma-t-job-${process.pid}-${Date.now()}`;
  const script = `$ErrorActionPreference = 'Stop'
$p = New-Object System.CodeDom.Compiler.CompilerParameters; $p.GenerateInMemory = $true
$r = (New-Object Microsoft.CSharp.CSharpCodeProvider).CompileAssemblyFromSource($p, @'
${SOURCE}
'@)
if ($r.Errors.HasErrors) { throw ($r.Errors | Out-String) }
$job = [MaJob]::Create('${name}', ${process.pid})
# The test process, by a handle held from here on: its pid cannot pass to another process meanwhile.
$test = Get-Process -Id ${process.pid}; $null = $test.Handle
$dir = '${dir}'
[Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
while (-not $test.HasExited) {
  try { $requests = [IO.Directory]::GetFiles($dir, '*.req') } catch { $requests = @() }
  foreach ($req in $requests) {
    try {
      $l = [IO.File]::ReadAllLines($req)
      $pids = if ($l[1]) { [int[]]($l[1] -split ',') } else { $null }
      $text = switch ($l[0]) {
        'end' { [MaJob]::End('${name}', $pids, [int]$l[2], @(${process.pid}), $PID) }
        'outside' { [MaJob]::Outside('${name}', $pids) }
        'members' { [MaJob]::List('${name}', $PID) }
        'processes' { (([wmisearcher]'SELECT ProcessId, ParentProcessId, CommandLine FROM Win32_Process').Get() | ForEach-Object { [string]$_['ProcessId'] + "\`t" + [string]$_['ParentProcessId'] + "\`t" + [string]$_['CommandLine'] }) -join "\`n" }
        default { throw "unknown request $($l[0])" }
      }
    } catch { $text = "error\`t$($_.Exception.Message)" }
    try {
      [IO.File]::WriteAllText("$req.tmp", [string]$text)
      [IO.File]::Move("$req.tmp", ($req -replace '\\.req$', '.res'))
      [IO.File]::Delete($req)
    } catch { }
  }
  Start-Sleep -Milliseconds 20
}
# The test has ended: end what it left, all members, then close the job (which would end them too).
[void][MaJob]::End('${name}', $null, 0, @(), $PID)`;
  writeFileSync(join(dir, "holder.ps1"), script);
  const holder = spawn("powershell.exe", [...PS.slice(0, -1), "-File", join(dir, "holder.ps1")], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let err = "";
  holder.stderr.on("data", (c) => { err += c; });
  await new Promise((resolve, reject) => {
    holder.stdout.on("data", (c) => String(c).includes("ready") && resolve());
    holder.once("exit", (code) => {
      rmSync(dir, { recursive: true, force: true });
      reject(new Error(`the Job Object holder ended (exit ${code}) before it was ready: ${err.trim()}`));
    });
  });
  holder.unref();
  for (const s of [holder.stdout, holder.stderr]) s.unref?.();
  job = { name, dir, holder: holder.pid };
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return name;
}

/** Sends the holder one request and waits for its answer, synchronously (cleanups run in exit paths). */
function ask(op, pids = null, tree = 0) {
  const base = join(job.dir, `${++seq}`);
  writeFileSync(`${base}.tmp`, [op, pids ? pids.map(Number).join(",") : "", String(tree)].join("\n"));
  renameSync(`${base}.tmp`, `${base}.req`);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + 60000; Date.now() < end; Atomics.wait(wait, 0, 0, 10)) {
    let text;
    try { text = readFileSync(`${base}.res`, "utf8"); } catch { continue; }
    rmSync(`${base}.res`, { force: true });
    if (text.startsWith("error\t")) throw new Error(`the Job Object holder: ${text.slice(6)}`);
    return text;
  }
  throw new Error(`the Job Object holder did not answer "${op}" in 60 s`);
}

/**
 * Ends the given pids (all members but this process with `pids` null; with `{ tree }` that pid
 * and its members below it) when the job holds them, synchronously. Returns { ended, left, gone };
 * `left` are processes the job does not hold: they are never ended. Without a job (not Windows,
 * or useJob() not called) it ends nothing and returns every pid as left.
 */
export function endInJob(pids, { tree = 0 } = {}) {
  if (!job) return { ended: [], left: (pids ?? []).map(Number), gone: [] };
  const res = { ended: [], left: [], gone: [] };
  for (const l of ask("end", pids, tree).split(/\r?\n/)) { const [what, pid] = l.split(" "); if (res[what]) res[what].push(Number(pid)); }
  return res;
}

/** The holder's pid: the test started it outside its own job, on purpose (null without a job). */
export const jobHolder = () => job?.holder ?? null;

/** The job's members but the holder and this process: pid -> parent pid (empty without a job). */
export function jobMembers() {
  if (!job) return new Map();
  return new Map(ask("members").split(/\r?\n/).filter(Boolean).map((l) => l.split("\t").map(Number)).filter(([pid]) => pid !== process.pid));
}

/** Of `pids`, those the job does not hold (Windows with a job; else none). */
export function outsideJob(pids) {
  if (!job || !pids.length) return [];
  return ask("outside", pids).split(/\r?\n/).filter(Boolean).map(Number);
}

/**
 * Every process on Windows as { pid, parent, cmd }: through the holder when there is a job (no
 * new PowerShell, which would write to the user's "Windows PowerShell" event log), else one query.
 * Throws when the list cannot be read: a caller that decides on it must not take that for "none".
 */
export function windowsProcesses() {
  let out = "";
  if (job) out = ask("processes");
  else {
    const script = "foreach ($p in ([wmisearcher]'SELECT ProcessId, ParentProcessId, CommandLine FROM Win32_Process').Get()) { [Console]::Out.WriteLine(([string]$p['ProcessId']) + \"`t\" + [string]$p['ParentProcessId'] + \"`t\" + [string]$p['CommandLine']) }";
    out = execFileSync("powershell.exe", [...PS, script], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  }
  const list = out.split(/\r?\n/).map((l) => l.split("\t")).filter(([pid]) => Number(pid)).map(([pid, parent, cmd = ""]) => ({ pid: Number(pid), parent: Number(parent), cmd }));
  // A running Windows always lists processes (this one, at least): none means WMI failed.
  if (!list.length) throw new Error("WMI listed no processes");
  return list;
}
