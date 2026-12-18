<#
Low-overhead Windows process sampler for the canvas-scale benchmark.

One NtQuerySystemInformation(SystemProcessInformation) call per tick reads every process; the
sampler then keeps the packaged app's process tree. Command lines are looked up once per
(pid, creation time), through NtQueryInformationProcess, or one batched Win32_Process query for
processes it cannot open. WMI is never queried every tick.

Before the first sample, the sampler checks its own row against the .NET view of itself. If that
check or any later parse fails, it switches to Get-CimInstance Win32_Process for the rest of the
run and reports samplerMode "cim-fallback", which has no cycle time or context switches.

Modes:
  -AppProcessId <pid> -IntervalMs <ms>   long-lived; one NDJSON line per tick (0 = on demand only)
  -AppProcessId <pid> -Once              one sample, then exit
  -SelfCheck                             compare its own NT row with Win32_Process; exit 0 or 1

Requests on stdin, one JSON object per line:
  {"cmd":"sample","id":7}      sample now; the line carries "requestId":7
  {"cmd":"interval","ms":1000} change the tick interval (0 stops periodic ticks)
  {"cmd":"target","pid":123}   follow another app process
  {"cmd":"exit"}               stop; stdin EOF also stops
The sampler also stops, after one final line with "appAlive":false, when the app process exits.
#>
[CmdletBinding()]
param(
  [int]$AppProcessId = 0,
  [int]$IntervalMs = 1000,
  [switch]$Once,
  [switch]$SelfCheck,
  [switch]$ForceCimFallback
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CanvasScaleSampler {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returnLength);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr buffer, int length, out int returnLength);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);

  const int SystemProcessInformation = 5;
  const int ProcessCommandLineInformation = 60;
  const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
  const int STATUS_BUFFER_TOO_SMALL = unchecked((int)0xC0000023);
  const int STATUS_BUFFER_OVERFLOW = unchecked((int)0x80000005);

  // SYSTEM_PROCESS_INFORMATION and SYSTEM_THREAD_INFORMATION on 64-bit Windows.
  const int P_NEXT = 0x00, P_THREADS = 0x04, P_PRIVATE_WS = 0x08, P_CYCLES = 0x18, P_CREATE = 0x20,
    P_USER = 0x28, P_KERNEL = 0x30, P_NAME_LENGTH = 0x38, P_NAME_BUFFER = 0x40, P_PID = 0x50,
    P_PARENT = 0x58, P_HANDLES = 0x60, P_WORKING_SET = 0x90, P_PRIVATE = 0xC8, P_READ_OPS = 0xD0,
    P_WRITE_OPS = 0xD8, P_OTHER_OPS = 0xE0, P_READ_BYTES = 0xE8, P_WRITE_BYTES = 0xF0,
    P_OTHER_BYTES = 0xF8, P_SIZE = 0x100, T_SIZE = 0x50, T_CONTEXT_SWITCHES = 0x40;

  public sealed class Row {
    public int Pid, ParentPid, Threads, Handles;
    public string Name, Path, CommandLine;
    public long CreateTime, UserTime, KernelTime, CycleTime, ContextSwitches, WorkingSet,
      PrivateWorkingSet, PrivateBytes, ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
  }
  struct Entry { public int Pid, Parent; public long Create; public int Offset; }

  static IntPtr buffer = IntPtr.Zero;
  static int bufferSize = 0;
  static readonly Dictionary<string, string[]> details = new Dictionary<string, string[]>();
  static readonly BlockingCollection<string> requests = new BlockingCollection<string>();
  public static long SystemIdleTime;
  public static List<int> Missing = new List<int>();

  static string Key(int pid, long create) { return pid.ToString(CultureInfo.InvariantCulture) + ":" + create.ToString(CultureInfo.InvariantCulture); }

  static void Query() {
    if (IntPtr.Size != 8) throw new Exception("The NT sampler parses 64-bit layouts only");
    if (bufferSize == 0) { bufferSize = 1 << 20; buffer = Marshal.AllocHGlobal(bufferSize); }
    for (int attempt = 0; attempt < 8; attempt++) {
      int needed;
      int status = NtQuerySystemInformation(SystemProcessInformation, buffer, bufferSize, out needed);
      if (status == 0) return;
      if (status != STATUS_INFO_LENGTH_MISMATCH && status != STATUS_BUFFER_TOO_SMALL)
        throw new Exception("NtQuerySystemInformation failed: 0x" + status.ToString("X8"));
      Marshal.FreeHGlobal(buffer);
      bufferSize = Math.Max(bufferSize * 2, needed + (256 << 10));
      buffer = Marshal.AllocHGlobal(bufferSize);
    }
    throw new Exception("NtQuerySystemInformation kept growing");
  }

  static List<Entry> Entries() {
    var entries = new List<Entry>(512);
    int offset = 0;
    while (true) {
      if (offset < 0 || offset + P_SIZE > bufferSize) throw new Exception("Process entry outside buffer");
      IntPtr entry = buffer + offset;
      entries.Add(new Entry {
        Pid = (int)Marshal.ReadInt64(entry, P_PID),
        Parent = (int)Marshal.ReadInt64(entry, P_PARENT),
        Create = Marshal.ReadInt64(entry, P_CREATE),
        Offset = offset
      });
      int next = Marshal.ReadInt32(entry, P_NEXT);
      if (next == 0) break;
      offset += next;
    }
    return entries;
  }

  static Row Parse(Entry e) {
    IntPtr p = buffer + e.Offset;
    int threads = Marshal.ReadInt32(p, P_THREADS);
    if (threads < 0 || e.Offset + P_SIZE + (long)threads * T_SIZE > bufferSize) throw new Exception("Thread array outside buffer");
    long switches = 0;
    for (int t = 0; t < threads; t++) switches += (uint)Marshal.ReadInt32(p, P_SIZE + t * T_SIZE + T_CONTEXT_SWITCHES);
    int nameLength = (ushort)Marshal.ReadInt16(p, P_NAME_LENGTH);
    IntPtr nameBuffer = Marshal.ReadIntPtr(p, P_NAME_BUFFER);
    string name = e.Pid == 0 ? "Idle" : (nameBuffer == IntPtr.Zero || nameLength == 0 ? "" : Marshal.PtrToStringUni(nameBuffer, nameLength / 2));
    return new Row {
      Pid = e.Pid, ParentPid = e.Parent, Threads = threads, Handles = Marshal.ReadInt32(p, P_HANDLES), Name = name,
      CreateTime = e.Create, UserTime = Marshal.ReadInt64(p, P_USER), KernelTime = Marshal.ReadInt64(p, P_KERNEL),
      CycleTime = Marshal.ReadInt64(p, P_CYCLES), ContextSwitches = switches,
      WorkingSet = Marshal.ReadInt64(p, P_WORKING_SET), PrivateWorkingSet = Marshal.ReadInt64(p, P_PRIVATE_WS),
      PrivateBytes = Marshal.ReadInt64(p, P_PRIVATE), ReadOps = Marshal.ReadInt64(p, P_READ_OPS),
      WriteOps = Marshal.ReadInt64(p, P_WRITE_OPS), OtherOps = Marshal.ReadInt64(p, P_OTHER_OPS),
      ReadBytes = Marshal.ReadInt64(p, P_READ_BYTES), WriteBytes = Marshal.ReadInt64(p, P_WRITE_BYTES),
      OtherBytes = Marshal.ReadInt64(p, P_OTHER_BYTES)
    };
  }

  static string ReadUnicodeString(IntPtr structure) {
    int length = (ushort)Marshal.ReadInt16(structure, 0);
    IntPtr text = Marshal.ReadIntPtr(structure, IntPtr.Size);
    return length == 0 || text == IntPtr.Zero ? "" : Marshal.PtrToStringUni(text, length / 2);
  }

  // Image path and command line, read once per process instance. null when the process cannot be opened.
  static string[] Lookup(int pid) {
    IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (process == IntPtr.Zero) return null;
    try {
      var path = new StringBuilder(1024); int size = path.Capacity;
      string image = QueryFullProcessImageName(process, 0, path, ref size) ? path.ToString(0, size) : null;
      int needed;
      int status = NtQueryInformationProcess(process, ProcessCommandLineInformation, IntPtr.Zero, 0, out needed);
      if (needed <= 0 || needed > (1 << 20)) return image == null ? null : new[] { image, null };
      IntPtr data = Marshal.AllocHGlobal(needed);
      try {
        status = NtQueryInformationProcess(process, ProcessCommandLineInformation, data, needed, out needed);
        if (status != 0) return image == null ? null : new[] { image, null };
        return new[] { image, ReadUnicodeString(data) };
      } finally { Marshal.FreeHGlobal(data); }
    } finally { CloseHandle(process); }
  }

  public static void Remember(int pid, long create, string path, string commandLine) {
    details[Key(pid, create)] = new[] { path, commandLine };
  }

  // The app process and its descendants. A child must not predate its parent, which excludes a
  // reused parent PID.
  public static List<Row> Collect(int appPid) {
    Query();
    var entries = Entries();
    var byParent = new Dictionary<int, List<Entry>>();
    Entry? app = null;
    SystemIdleTime = 0;
    foreach (var e in entries) {
      if (e.Pid == 0) SystemIdleTime = Marshal.ReadInt64(buffer + e.Offset, P_KERNEL);
      if (e.Pid == appPid) app = e;
      List<Entry> list;
      if (!byParent.TryGetValue(e.Parent, out list)) byParent[e.Parent] = list = new List<Entry>();
      list.Add(e);
    }
    var rows = new List<Row>();
    Missing = new List<int>();
    if (app == null) return rows;
    var queue = new Queue<Entry>(); queue.Enqueue(app.Value);
    var seen = new HashSet<int>();
    var live = new HashSet<string>();
    while (queue.Count > 0) {
      var e = queue.Dequeue();
      if (!seen.Add(e.Pid)) continue;
      var row = Parse(e);
      string key = Key(e.Pid, e.Create);
      live.Add(key);
      string[] cached;
      if (!details.TryGetValue(key, out cached)) {
        cached = Lookup(e.Pid);
        if (cached != null && cached[1] != null) details[key] = cached;
        else Missing.Add(e.Pid);
      }
      if (cached != null) { row.Path = cached[0]; row.CommandLine = cached[1]; }
      rows.Add(row);
      List<Entry> children;
      if (byParent.TryGetValue(e.Pid, out children))
        foreach (var child in children)
          if (child.Pid != e.Pid && child.Create >= e.Create) queue.Enqueue(child);
    }
    var stale = new List<string>();
    foreach (var key in details.Keys) if (!live.Contains(key)) stale.Add(key);
    foreach (var key in stale) details.Remove(key);
    return rows;
  }

  public static void Fill(List<Row> rows) {
    foreach (var row in rows) {
      string[] cached;
      if (row.CommandLine == null && details.TryGetValue(Key(row.Pid, row.CreateTime), out cached)) {
        row.Path = row.Path ?? cached[0]; row.CommandLine = cached[1];
      }
    }
  }

  // Null when the sampler's own row agrees with .NET; otherwise the reason it does not.
  public static string Validate() {
    try {
      var self = Process.GetCurrentProcess();
      self.Refresh();
      var rows = Collect(self.Id);
      if (rows.Count == 0 || rows[0].Pid != self.Id) return "own process missing from SystemProcessInformation";
      var row = rows[0];
      long startedFileTime = self.StartTime.ToUniversalTime().ToFileTimeUtc();
      double cpuMs = (row.UserTime + row.KernelTime) / 10000.0;
      if (Math.Abs(row.CreateTime - startedFileTime) > 20000000) return "creation time disagrees by over 2 s";
      if (!self.ProcessName.Equals(System.IO.Path.GetFileNameWithoutExtension(row.Name), StringComparison.OrdinalIgnoreCase)) return "image name '" + row.Name + "' is not '" + self.ProcessName + "'";
      if (row.WorkingSet <= 0 || row.WorkingSet > (1L << 40)) return "working set out of range";
      if (row.PrivateBytes <= 0 || row.PrivateBytes > (1L << 40)) return "private bytes out of range";
      if (row.UserTime < 0 || row.KernelTime < 0 || cpuMs > self.TotalProcessorTime.TotalMilliseconds + 5000) return "CPU time out of range";
      if (row.CycleTime < 0 || row.ContextSwitches <= 0) return "cycle time or context switches out of range";
      if (row.Threads <= 0 || Math.Abs(row.Threads - self.Threads.Count) > 32) return "thread count disagrees";
      if (row.ReadOps < 0 || row.WriteOps < 0 || row.OtherOps < 0 || row.ReadBytes < 0 || row.WriteBytes < 0 || row.OtherBytes < 0) return "IO counters negative";
      return null;
    } catch (Exception error) { return error.Message; }
  }

  public static double SelfCpuMs() {
    var self = Process.GetCurrentProcess(); self.Refresh();
    return self.TotalProcessorTime.TotalMilliseconds;
  }

  // stdin lines arrive on a background thread; null marks EOF.
  public static void WatchInput() {
    var thread = new Thread(() => {
      try { string line; while ((line = Console.In.ReadLine()) != null) requests.Add(line); }
      catch { }
      requests.Add(null);
    });
    thread.IsBackground = true;
    thread.Start();
  }
  // Waits up to timeoutMs (-1 forever). Returns "" on timeout, null at EOF, otherwise the line.
  public static string Next(int timeoutMs) {
    string line;
    if (requests.TryTake(out line, timeoutMs)) return line;
    return "";
  }

  static void Str(StringBuilder json, string value) {
    if (value == null) { json.Append("null"); return; }
    json.Append('"');
    foreach (char c in value) {
      switch (c) {
        case '"': json.Append("\\\""); break;
        case '\\': json.Append("\\\\"); break;
        case '\n': json.Append("\\n"); break;
        case '\r': json.Append("\\r"); break;
        case '\t': json.Append("\\t"); break;
        default:
          if (c < 0x20) json.Append("\\u").Append(((int)c).ToString("x4")); else json.Append(c);
          break;
      }
    }
    json.Append('"');
  }
  static void Num(StringBuilder json, string name, double value) {
    json.Append(",\"").Append(name).Append("\":").Append(value.ToString("R", CultureInfo.InvariantCulture));
  }
  static void Int(StringBuilder json, string name, long value) {
    json.Append(",\"").Append(name).Append("\":").Append(value.ToString(CultureInfo.InvariantCulture));
  }

  public static string RowsJson(List<Row> rows) {
    var json = new StringBuilder(rows.Count * 512 + 2);
    json.Append('[');
    for (int i = 0; i < rows.Count; i++) {
      var r = rows[i];
      if (i > 0) json.Append(',');
      json.Append("{\"pid\":").Append(r.Pid.ToString(CultureInfo.InvariantCulture));
      Int(json, "parentPid", r.ParentPid);
      json.Append(",\"name\":"); Str(json, r.Name);
      json.Append(",\"path\":"); Str(json, r.Path);
      json.Append(",\"commandLine\":"); Str(json, r.CommandLine);
      json.Append(",\"createdAt\":"); Str(json, DateTime.FromFileTimeUtc(r.CreateTime).ToString("o", CultureInfo.InvariantCulture));
      Num(json, "cpuMs", (r.UserTime + r.KernelTime) / 10000.0);
      Num(json, "userMs", r.UserTime / 10000.0);
      Num(json, "kernelMs", r.KernelTime / 10000.0);
      Int(json, "cycleTime", r.CycleTime);
      Int(json, "contextSwitches", r.ContextSwitches);
      Int(json, "threadCount", r.Threads);
      Int(json, "handleCount", r.Handles);
      Int(json, "workingSetBytes", r.WorkingSet);
      Int(json, "privateWorkingSetBytes", r.PrivateWorkingSet);
      Int(json, "privateBytes", r.PrivateBytes);
      Int(json, "readBytes", r.ReadBytes);
      Int(json, "writeBytes", r.WriteBytes);
      Int(json, "otherBytes", r.OtherBytes);
      Int(json, "readOperations", r.ReadOps);
      Int(json, "writeOperations", r.WriteOps);
      Int(json, "otherOperations", r.OtherOps);
      json.Append('}');
    }
    json.Append(']');
    return json.ToString();
  }

  public static string Quote(string value) { var json = new StringBuilder(); Str(json, value); return json.ToString(); }
}
'@

$script:mode = if ($ForceCimFallback) { 'cim-fallback' } else { 'nt-query' }
$script:fallbackReason = if ($ForceCimFallback) { 'forced by -ForceCimFallback' } else { $null }
$script:seq = 0
$script:lastSelfCpuMs = [CanvasScaleSampler]::SelfCpuMs()
$script:appCreatedAt = $null
$logicalProcessors = [Environment]::ProcessorCount

function Get-NowMs { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Get-CimRows([int]$appPid) {
  $all = @(Get-CimInstance Win32_Process)
  $owned = [System.Collections.Generic.HashSet[int]]::new()
  if ($all | Where-Object { [int]$_.ProcessId -eq $appPid }) { [void]$owned.Add($appPid) }
  do {
    $changed = $false
    foreach ($entry in $all) {
      if ($owned.Contains([int]$entry.ParentProcessId) -and !$owned.Contains([int]$entry.ProcessId)) {
        [void]$owned.Add([int]$entry.ProcessId); $changed = $true
      }
    }
  } while ($changed -and $owned.Count -gt 0)
  $idle = $all | Where-Object { [int]$_.ProcessId -eq 0 } | Select-Object -First 1
  $script:cimIdleMs = if ($idle) { [double]$idle.KernelModeTime / 10000 } else { $null }
  @($all | Where-Object { $owned.Contains([int]$_.ProcessId) } | ForEach-Object {
    [ordered]@{
      pid = [int]$_.ProcessId
      parentPid = [int]$_.ParentProcessId
      name = $_.Name
      path = $_.ExecutablePath
      commandLine = $_.CommandLine
      createdAt = $_.CreationDate.ToUniversalTime().ToString('o')
      cpuMs = ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 10000
      userMs = [double]$_.UserModeTime / 10000
      kernelMs = [double]$_.KernelModeTime / 10000
      cycleTime = $null
      contextSwitches = $null
      threadCount = [int]$_.ThreadCount
      handleCount = [int]$_.HandleCount
      workingSetBytes = [double]$_.WorkingSetSize
      privateWorkingSetBytes = $null
      privateBytes = [double]$_.PrivatePageCount
      readBytes = [double]$_.ReadTransferCount
      writeBytes = [double]$_.WriteTransferCount
      otherBytes = [double]$_.OtherTransferCount
      readOperations = [double]$_.ReadOperationCount
      writeOperations = [double]$_.WriteOperationCount
      otherOperations = [double]$_.OtherOperationCount
    }
  })
}

# Processes the sampler could not open get their image path and command line from one batched
# Win32_Process query, once per process instance.
function Resolve-Missing($rows) {
  $missing = @([CanvasScaleSampler]::Missing)
  if ($missing.Count -eq 0) { return }
  $filter = ($missing | ForEach-Object { "ProcessId=$_" }) -join ' OR '
  try {
    foreach ($entry in @(Get-CimInstance Win32_Process -Filter $filter)) {
      $row = $rows | Where-Object { $_.Pid -eq [int]$entry.ProcessId } | Select-Object -First 1
      if ($row) { [CanvasScaleSampler]::Remember($row.Pid, $row.CreateTime, $entry.ExecutablePath, [string]$entry.CommandLine) }
    }
  } catch { }
  [CanvasScaleSampler]::Fill($rows)
}

function Switch-ToFallback([string]$reason) {
  $script:mode = 'cim-fallback'
  $script:fallbackReason = $reason
}

function Write-Sample([int]$appPid, $requestId) {
  $started = Get-NowMs
  $tick = [Diagnostics.Stopwatch]::StartNew()
  $processesJson = $null
  $appAlive = $false
  $idleMs = $null
  if ($script:mode -eq 'nt-query') {
    try {
      $rows = [CanvasScaleSampler]::Collect($appPid)
      Resolve-Missing $rows
      $processesJson = [CanvasScaleSampler]::RowsJson($rows)
      $idleMs = [CanvasScaleSampler]::SystemIdleTime / 10000
      $appRow = $rows | Where-Object { $_.Pid -eq $appPid } | Select-Object -First 1
      if ($appRow) {
        $created = [DateTime]::FromFileTimeUtc($appRow.CreateTime).ToString('o')
        if ($null -eq $script:appCreatedAt) { $script:appCreatedAt = $created }
        $appAlive = $created -eq $script:appCreatedAt
      }
    } catch {
      Switch-ToFallback "NT parse failed during sampling: $($_.Exception.Message)"
    }
  }
  if ($script:mode -eq 'cim-fallback') {
    $rows = @(Get-CimRows $appPid)
    $processesJson = if ($rows.Count) { ConvertTo-Json -InputObject $rows -Depth 4 -Compress } else { '[]' }
    if (!$processesJson.StartsWith('[')) { $processesJson = "[$processesJson]" }
    $idleMs = $script:cimIdleMs
    $appRow = $rows | Where-Object { $_.pid -eq $appPid } | Select-Object -First 1
    if ($appRow) {
      if ($null -eq $script:appCreatedAt) { $script:appCreatedAt = $appRow.createdAt }
      $appAlive = $true
    }
  }
  $tick.Stop()
  $completed = Get-NowMs
  $selfCpu = [CanvasScaleSampler]::SelfCpuMs()
  $overhead = $selfCpu - $script:lastSelfCpuMs
  $script:lastSelfCpuMs = $selfCpu
  $script:seq++
  $inv = [Globalization.CultureInfo]::InvariantCulture
  $line = '{"type":"sample","seq":' + $script:seq +
    ',"requestId":' + $(if ($null -eq $requestId) { 'null' } else { [CanvasScaleSampler]::Quote([string]$requestId) }) +
    ',"samplerMode":"' + $script:mode + '"' +
    ',"fallbackReason":' + [CanvasScaleSampler]::Quote($script:fallbackReason) +
    ',"samplerPid":' + $PID +
    ',"appProcessId":' + $appPid +
    ',"appAlive":' + $(if ($appAlive) { 'true' } else { 'false' }) +
    ',"startedAtMs":' + $started +
    ',"completedAtMs":' + $completed +
    ',"samplerTickMs":' + $tick.Elapsed.TotalMilliseconds.ToString('R', $inv) +
    ',"samplerOverheadCpuMs":' + $overhead.ToString('R', $inv) +
    ',"samplerCpuMs":' + $selfCpu.ToString('R', $inv) +
    ',"systemIdleCpuMs":' + $(if ($null -eq $idleMs) { 'null' } else { ([double]$idleMs).ToString('R', $inv) }) +
    ',"logicalProcessors":' + $logicalProcessors +
    ',"processes":' + $processesJson + '}'
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
  return $appAlive
}

if ($SelfCheck) {
  $reason = [CanvasScaleSampler]::Validate()
  $nt = [CanvasScaleSampler]::Collect($PID)
  $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
  $row = $nt | Select-Object -First 1
  $checks = [ordered]@{}
  $checks.validate = $null -eq $reason
  if ($row -and $cim) {
    $checks.parentPid = $row.ParentPid -eq [int]$cim.ParentProcessId
    $checks.name = [StringComparer]::OrdinalIgnoreCase.Equals($row.Name, $cim.Name)
    $checks.createdAt = [Math]::Abs(([DateTime]::FromFileTimeUtc($row.CreateTime) - $cim.CreationDate.ToUniversalTime()).TotalMilliseconds) -lt 1000
    $checks.commandLine = $row.CommandLine -eq $cim.CommandLine
    $checks.handleCountPositive = $row.Handles -gt 0
    # NT was read before CIM, so a monotonic NT counter cannot exceed CIM's by much.
    $checks.cpuMs = (($row.UserTime + $row.KernelTime) / 10000) -le ((([double]$cim.KernelModeTime + [double]$cim.UserModeTime) / 10000) + 1000)
    $checks.readOperations = $row.ReadOps -le ([double]$cim.ReadOperationCount + 10000)
    $checks.workingSetRatio = ($row.WorkingSet / [double]$cim.WorkingSetSize) -gt 0.5 -and ($row.WorkingSet / [double]$cim.WorkingSetSize) -lt 2
    $checks.privateBytesRatio = ($row.PrivateBytes / [double]$cim.PrivatePageCount) -gt 0.5 -and ($row.PrivateBytes / [double]$cim.PrivatePageCount) -lt 2
  } else { $checks.rowsPresent = $false }
  $ok = -not (@($checks.Values) -contains $false)
  [ordered]@{
    type = 'self-check'; ok = $ok; reason = $reason; checks = $checks
    nt = if ($row) { [CanvasScaleSampler]::RowsJson([System.Collections.Generic.List[CanvasScaleSampler+Row]]@($row)) | ConvertFrom-Json } else { $null }
    cim = if ($cim) { [ordered]@{ pid = [int]$cim.ProcessId; parentPid = [int]$cim.ParentProcessId; name = $cim.Name; commandLine = $cim.CommandLine; workingSetBytes = [double]$cim.WorkingSetSize; privateBytes = [double]$cim.PrivatePageCount; cpuMs = ([double]$cim.KernelModeTime + [double]$cim.UserModeTime) / 10000 } } else { $null }
  } | ConvertTo-Json -Depth 6 -Compress
  exit $(if ($ok) { 0 } else { 1 })
}

if ($AppProcessId -le 0) { throw '-AppProcessId is required unless -SelfCheck is given' }
if ($IntervalMs -lt 0) { throw '-IntervalMs must be 0 (on demand) or positive' }

if ($script:mode -eq 'nt-query') {
  $reason = [CanvasScaleSampler]::Validate()
  if ($null -ne $reason) { Switch-ToFallback "self-validation failed: $reason" }
}
$script:lastSelfCpuMs = [CanvasScaleSampler]::SelfCpuMs()

if ($Once) {
  [void](Write-Sample $AppProcessId $null)
  exit 0
}

[CanvasScaleSampler]::WatchInput()
[Console]::Out.WriteLine('{"type":"ready","samplerMode":"' + $script:mode + '","fallbackReason":' + [CanvasScaleSampler]::Quote($script:fallbackReason) + ',"samplerPid":' + $PID + ',"intervalMs":' + $IntervalMs + ',"logicalProcessors":' + $logicalProcessors + '}')
[Console]::Out.Flush()

$interval = $IntervalMs
$target = $AppProcessId
$nextTick = if ($interval -gt 0) { [Environment]::TickCount64 } else { [long]::MaxValue }
while ($true) {
  $wait = if ($nextTick -eq [long]::MaxValue) { -1 } else { [int][Math]::Max(0, $nextTick - [Environment]::TickCount64) }
  $line = [CanvasScaleSampler]::Next($wait)
  if ($null -eq $line) { break }
  if ($line -eq '') {
    $alive = Write-Sample $target $null
    if (!$alive) { break }
    $nextTick += $interval
    if ($nextTick -lt [Environment]::TickCount64) { $nextTick = [Environment]::TickCount64 + $interval }
    continue
  }
  try { $request = $line | ConvertFrom-Json } catch { continue }
  $alive = $true
  switch ([string]$request.cmd) {
    'exit' { break }
    'sample' {
      $alive = Write-Sample $target $request.id
      if (!$alive) { break }
    }
    'interval' {
      $interval = [int]$request.ms
      $nextTick = if ($interval -gt 0) { [Environment]::TickCount64 + $interval } else { [long]::MaxValue }
      [Console]::Out.WriteLine('{"type":"interval","intervalMs":' + $interval + ',"requestId":' + [CanvasScaleSampler]::Quote([string]$request.id) + '}')
      [Console]::Out.Flush()
    }
    'target' {
      $target = [int]$request.pid
      $script:appCreatedAt = $null
      [Console]::Out.WriteLine('{"type":"target","appProcessId":' + $target + ',"requestId":' + [CanvasScaleSampler]::Quote([string]$request.id) + '}')
      [Console]::Out.Flush()
    }
  }
  if ([string]$request.cmd -eq 'exit') { break }
  if ([string]$request.cmd -eq 'sample' -and !$alive) { break }
}
exit 0
