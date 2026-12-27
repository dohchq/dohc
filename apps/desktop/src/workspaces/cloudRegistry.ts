import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { isRecord } from "@dohc/workspace-core/records";

const syncRootManager = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager";
const queries = {
  hklmSyncRoots: ["HKLM\\" + syncRootManager],
  hkcuSyncRoots: ["HKCU\\" + syncRootManager],
  oneDriveAccounts: ["HKCU\\Software\\Microsoft\\OneDrive\\Accounts"],
  googleDriveHkcu: ["HKCU\\Software\\Google\\DriveFS"],
  googleDrivePolicy: ["HKLM\\Software\\Policies\\Google\\DriveFS"],
  googleDriveHklm: ["HKLM\\Software\\Google\\DriveFS"],
  boxPrefs: ["HKCU\\Software\\Box\\Box\\preferences", "sync_directory_path"],
  boxCustomLocation: ["HKLM\\SOFTWARE\\Box\\Box", "CustomBoxLocation"],
} as const;

export type CloudRegistry = Partial<Record<keyof typeof queries, string>>;
const sources = Object.keys(queries) as (keyof typeof queries)[];

// reg.exe replaces characters outside the console code page before Node sees
// them. Read strings through .NET in one process and send UTF-8. Only the
// fixed keys above go into the command. Registry contents stay data.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Read-CloudKey($key, $only) {
  if ($null -eq $key) { return }
  try {
    $key.Name
    $allPaths = $key.Name -match '\\(UserSyncRoots|ScopeIdToMountPointPathCache)$'
    foreach ($name in $key.GetValueNames()) {
      if ($only) {
        if ($name -ne $only) { continue }
      } elseif (!$allPaths -and $name -notin 'UserFolder','MountPointPath','DefaultMountPoint','PerAccountPreferences') {
        continue
      }
      $value = $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')
      if ($value -is [string]) { '    ' + $name + '    REG_SZ    ' + $value }
    }
    if (!$only) {
      foreach ($child in $key.GetSubKeyNames()) {
        # A listed provider can be unreadable even when its siblings are available.
        try { Read-CloudKey ($key.OpenSubKey($child)) '' } catch { continue }
      }
    }
  } finally { $key.Dispose() }
}
$out = @{}
${sources
  .map((source) => {
    const [key, only = ""] = queries[source];
    const hive = key.startsWith("HKLM\\") ? "LocalMachine" : "CurrentUser";
    const open = `[Microsoft.Win32.Registry]::${hive}.OpenSubKey('${key.slice(5)}')`;
    return `try { $out.${source} = (Read-CloudKey (${open}) '${only}') -join [Environment]::NewLine } catch {}`;
  })
  .join("\n")}
ConvertTo-Json -InputObject $out -Compress
`;

function run(file: string, args: string[]): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    execFile(
      file,
      args,
      {
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout) => resolve(error ? null : stdout),
    );
  }).catch(() => null);
}

export async function readCloudRegistry(): Promise<CloudRegistry> {
  const system = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const output = await run(win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
  const result: CloudRegistry = {};
  if (output) {
    try {
      const parsed: unknown = JSON.parse(output);
      if (isRecord(parsed)) {
        for (const source of sources) {
          const value = parsed[source];
          if (typeof value === "string") result[source] = value;
        }
      }
    } catch {
      // Fall back to the individual queries below.
    }
  }
  // A blocked shell or an unreadable key need not hide the other providers.
  await Promise.all(
    sources.map(async (source) => {
      if (result[source] !== undefined) return;
      const [key, only] = queries[source];
      const text = await run(win32.join(system, "reg.exe"), [
        "query",
        key,
        ...(only ? ["/v", only] : ["/s"]),
      ]);
      if (text) result[source] = text;
    }),
  );
  return result;
}
