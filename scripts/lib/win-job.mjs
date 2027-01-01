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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const PS = ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-Command"];
const load = (dll) => `$ErrorActionPreference = 'Stop'; [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes('${dll}'))`;

/**
 * Puts this process in a new Job Object (Windows only; call it before starting any process).
 * The holder keeps the job open until this process ends, then ends what is left in it. Returns
 * the job's name; throws when the job cannot be made, so a test never runs outside it.
 */
export async function useJob() {
  if (process.platform !== "win32" || job) return job?.name ?? null;
  const dir = mkdtempSync(join(tmpdir(), "ma-job-"));
  const dll = join(dir, "majob.dll");
  const name = `ma-t-job-${process.pid}-${Date.now()}`;
  // Compiled to a file and loaded from its bytes: no process locks the file, and each ender loads it fast.
  const script = `$ErrorActionPreference = 'Stop'
$p = New-Object System.CodeDom.Compiler.CompilerParameters; $p.OutputAssembly = '${dll}'; $p.GenerateInMemory = $false
$r = (New-Object Microsoft.CSharp.CSharpCodeProvider).CompileAssemblyFromSource($p, @'
${SOURCE}
'@)
if ($r.Errors.HasErrors) { throw ($r.Errors | Out-String) }
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes('${dll}'))
$job = [MaJob]::Create('${name}', ${process.pid})
[Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
while ($null -ne [Console]::In.ReadLine()) { }
# The test has ended: end what it left, all members, then close the job (which would end them too).
[void][MaJob]::End('${name}', $null, 0, @(), $PID)`;
  writeFileSync(join(dir, "holder.ps1"), script);
  const holder = spawn("powershell.exe", [...PS.slice(0, -1), "-File", join(dir, "holder.ps1")], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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
  for (const s of [holder.stdin, holder.stdout, holder.stderr]) s.unref?.();
  job = { name, dll, holder: holder.pid };
  // The helper is loaded from its bytes, so nothing holds the folder.
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return name;
}

/**
 * Ends the given pids (all members but this process with `pids` null; with `{ tree }` that pid
 * and its members below it) when the job holds them, synchronously. Returns { ended, left, gone };
 * `left` are processes the job does not hold: they are never ended. Without a job (not Windows,
 * or useJob() not called) it ends nothing and returns every pid as left.
 */
export function endInJob(pids, { tree = 0 } = {}) {
  if (!job) return { ended: [], left: (pids ?? []).map(Number), gone: [] };
  const list = pids ? `@(${pids.map(Number).join(",")})` : "$null";
  const out = execFileSync("powershell.exe", [...PS, `${load(job.dll)}; [MaJob]::End('${job.name}', ${list}, ${Number(tree)}, @(${process.pid}), $PID)`], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  const res = { ended: [], left: [], gone: [] };
  for (const l of out.split(/\r?\n/)) { const [what, pid] = l.split(" "); if (res[what]) res[what].push(Number(pid)); }
  return res;
}

/** The holder's pid: the test started it outside its own job, on purpose (null without a job). */
export const jobHolder = () => job?.holder ?? null;

/** Of `pids`, those the job does not hold (Windows with a job; else none). */
export function outsideJob(pids) {
  if (!job || !pids.length) return [];
  const out = execFileSync("powershell.exe", [...PS, `${load(job.dll)}; [MaJob]::Outside('${job.name}', @(${pids.map(Number).join(",")}))`], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  return out.split(/\r?\n/).filter(Boolean).map(Number);
}
