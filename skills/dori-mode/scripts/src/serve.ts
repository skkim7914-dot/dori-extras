import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { configPath, envFilePath } from "./config.ts";
import { powershellData as data } from "./powershell.ts";
import type { Clock } from "./run.ts";

// dori serve: one process that keeps a Dori's long-running loops up where there is no systemd and no bash (native
// Windows, where the owner wants a Dori without WSL): the sweeps dori-lanes.sh runs (watch, freshness, guard, state-git)
// and dead-panes, the Discord listener (dori-inbound.service) and the session watcher (dori-session-watch.service). Each
// loop is a child; its output lines go to the log stamped and tagged as dori-lanes.sh does it, and a child that exits is
// started again after a pause that doubles while it keeps failing (2 s up to 5 min, back to 2 s once it ran 10 min).
export type Loop = { readonly tag: string; readonly argv: readonly string[] };

// The host guard samples load, memory and disk with Unix tools (host-guard.ts); on native Windows it would read made-up
// values, so it is left out there until it has a Windows sampler. kakaoWatch: the KakaoTalk watcher
// (setups/discord-aoe/kakao-watch.ts), given only for a Dori with its own Kakao account (DORI_KAKAO_SELF_ID set), is a
// loop on native Windows only: it does what dori-kakao-watch.service does on Linux, where a second watcher on the same
// account would evict the service's login.
export const serveLoops = (bun: string, cli: string, sessionWatch: string, platform: string = process.platform, kakaoWatch?: string): Loop[] => [
  { tag: "watch", argv: [bun, cli, "watch"] },
  { tag: "freshness", argv: [bun, cli, "freshness", "--loop", "2"] },
  { tag: "dead-panes", argv: [bun, cli, "dead-panes", "--loop", "5"] },
  ...(platform === "win32" ? [] : [{ tag: "guard", argv: [bun, cli, "guard", "--loop", "1"] }]),
  { tag: "state-git", argv: [bun, cli, "state-git", "loop"] },
  { tag: "inbound", argv: [bun, cli, "inbound", "discord"] },
  { tag: "session-watch", argv: [bun, sessionWatch] },
  ...(platform === "win32" && kakaoWatch ? [{ tag: "kakao", argv: [bun, kakaoWatch] }] : []),
];

export type Running = { readonly lines: AsyncIterable<string>; readonly exited: Promise<number> };
export type ServeDeps = { readonly start: (argv: readonly string[]) => Running; readonly log: (line: string) => void; readonly clock: Clock; readonly stop?: () => boolean };

const FIRST_PAUSE_MS = 2_000;
const MAX_PAUSE_MS = 5 * 60_000;
const HEALTHY_MS = 10 * 60_000;

// Keeps one loop running until stop() says so; resolves then.
export const keep = async (loop: Loop, deps: ServeDeps): Promise<void> => {
  let pause = FIRST_PAUSE_MS;
  while (!deps.stop?.()) {
    const at = deps.clock.now();
    const child = deps.start(loop.argv);
    deps.log(`${loop.tag} SERVE_STARTED ${loop.argv.slice(1).join(" ")}`);
    const read = (async () => {
      for await (const line of child.lines) deps.log(`${loop.tag} ${line}`);
    })();
    const code = await child.exited;
    await read.catch(() => undefined);
    if (deps.stop?.()) return;
    if (deps.clock.now() - at >= HEALTHY_MS) pause = FIRST_PAUSE_MS;
    deps.log(`${loop.tag} SERVE_EXITED code ${code}; again in ${Math.round(pause / 1000)} s`);
    await deps.clock.sleep(pause);
    pause = Math.min(pause * 2, MAX_PAUSE_MS);
  }
};

export const serve = (loops: readonly Loop[], deps: ServeDeps): Promise<void[]> => Promise.all(loops.map((l) => keep(l, deps)));

// the lines of a child's stdout and stderr, split at line ends
export const linesOf = async function* (streams: readonly ReadableStream<Uint8Array>[]): AsyncIterable<string> {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let open = streams.length;
  for (const s of streams)
    void (async () => {
      let rest = "";
      // one decoder per stream: a character whose bytes span two chunks is joined, not replaced
      const decoder = new TextDecoder();
      for await (const chunk of s) {
        const parts = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
        rest = parts.pop() ?? "";
        queue.push(...parts.filter((p) => p.trim()));
        wake?.();
      }
      rest += decoder.decode();
      if (rest.trim()) queue.push(rest);
      open--;
      wake?.();
    })();
  for (;;) {
    while (queue.length) yield queue.shift() ?? "";
    if (!open) return;
    await new Promise<void>((r) => (wake = r));
    wake = undefined;
  }
};

export const spawnLoop = (argv: readonly string[]): Running => {
  // the environment as it is now (the instance serve resolved and its env file), not as this process started
  const p = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env } });
  return { lines: linesOf([p.stdout, p.stderr]), exited: p.exited };
};

export const fileLog = (file: string, clock: Clock): ((line: string) => void) => {
  mkdirSync(dirname(file), { recursive: true });
  closeSync(openSync(file, "a"));
  return (line) => appendFileSync(file, `${new Date(clock.now()).toISOString().slice(0, 19)}Z ${line}\n`);
};

// The logon task always runs every loop with the default log; --only or --log with --install-task is refused, not dropped.
export const installTaskRefusal = (only: readonly string[], log: string | undefined): string | undefined =>
  only.length || log ? "SERVE_TASK_REFUSED --install-task registers every loop with the default log; run it without --only and --log" : undefined;

// Windows: a Task Scheduler entry that starts dori serve at the user's logon and again within a minute whenever it is not
// running, in place of the systemd units and their Restart=. The scheduler's own restart setting is not used: it is
// about a task that failed to start, not one whose process was killed. While the task runs, IgnoreNew drops each minute's
// start.
// conhost --headless: where Windows Terminal is the default terminal, a task's console opens as a visible window there,
// -WindowStyle Hidden or not, and closing that window ends every loop (code 58, task result 0xC000013A: what the stops
// of 2026-12-29 left behind). A headless console has no window. conhost reports 0 to the scheduler whatever the script's
// exit code was.
// Stop-ScheduledTask ends only conhost. A serve left without its console cannot start any console program (each exits 66
// at once): herdr then lists nothing, so the log blames aoe (liveSessions throws its error then) and watch reports a live
// lead as LEAD_DOWN (2026-12-29 16:32 KST).
// So the entry script ends its serve when conhost goes, and ends one an earlier task left before it starts its own, which
// also keeps two listeners from answering the owner.
export const TASK_NAME = "Dori serve";
export const taskArgv = (bun: string, cli: string, stateDir: string, name: string = TASK_NAME): string[] => {
  const state = resolve(stateDir);
  const entry = join(state, "serve-task.ps1");
  mkdirSync(state, { recursive: true });
  // paths and names go in as data (powershellData), never as PowerShell text
  writeFileSync(entry, `\uFEFF$env:DORI_CONFIG = ${data(resolve(configPath()))}
$env:DORI_ENV_FILE = ${data(resolve(envFilePath()))}
$env:DORI_STATE_DIR = ${data(state)}
$doriArgv = @(${[bun, cli, "serve", "--log", join(state, "serve.log")].map(data).join(", ")})
$doriRest = @($doriArgv | Select-Object -Skip 1)
$left = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $doriArgv[0] -and $_.CommandLine -and $_.CommandLine.Contains($doriArgv[1]) -and $_.CommandLine.Contains(' serve ') -and $_.CommandLine.Contains($doriArgv[4]) })
foreach ($serve in $left) {
  Stop-Process -Id $serve.ProcessId -Force
  [IO.File]::AppendAllText($doriArgv[4], "$([DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss'))Z task SERVE_LEFTOVER_ENDED pid $($serve.ProcessId)" + [Environment]::NewLine)
}
$console = Get-Process -Id (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
[void][PowerShell]::Create().AddScript({
  param($console, $script)
  $console.WaitForExit()
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$script" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
}).AddArgument($console).AddArgument($PID).BeginInvoke()
& $doriArgv[0] @doriRest
# not exit: it would wait for the watcher above, which waits for a conhost that waits for this script
[Environment]::Exit($LASTEXITCODE)
`);
  const registration = [
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${data(`--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${entry}"`)}`,
    // a logon trigger for this user only: an all-users trigger needs an elevated caller
    "$logon = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)",
    // no -RepetitionDuration: it repeats for as long as the task is registered
    "$everyMinute = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)",
    // keep supervising on a laptop that runs on battery
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew",
    "$settings.ExecutionTimeLimit = 'PT0S'",
    `Register-ScheduledTask -TaskName ${data(name)} -Action $action -Trigger $logon, $everyMinute -Settings $settings -RunLevel Limited -Force | Out-Null`,
  ].join("; ");
  return ["powershell", "-NoProfile", "-NonInteractive", "-Command", registration];
};
