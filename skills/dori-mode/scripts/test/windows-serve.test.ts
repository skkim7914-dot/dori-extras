import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { powershellLiteral as quote } from "../src/powershell.ts";
import { taskArgv } from "../src/serve.ts";

setDefaultTimeout(40_000); // load-proof: most tests here start several PowerShell processes one after another, 3-4 s on an idle PC

const execute = async (argv: readonly string[]) => {
  const env = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !name.startsWith("DORI_")));
  const child = Bun.spawn([...argv], { env, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, out, err }).toMatchObject({ code: 0 });
  return out;
};

const taskFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "dori-task-review2-"));
  const dir = join(root, "O'\u2018\u2019\u201a\u201bConnor & semi; $name");
  mkdirSync(dir);
  const state = join(dir, "chosen state");
  const config = join(dir, "chosen.json");
  const envFile = join(dir, "chosen.env");
  const capture = join(root, "task.json");
  const cli = join(dir, "task-child.ts");
  writeFileSync(cli, `await Bun.write(${JSON.stringify(capture)}, JSON.stringify({
    config: process.env.DORI_CONFIG, env: process.env.DORI_ENV_FILE, state: process.env.DORI_STATE_DIR,
    argv: process.argv.slice(2),
  }));`);
  const previousConfig = process.env["DORI_CONFIG"];
  const previousEnv = process.env["DORI_ENV_FILE"];
  let argv: string[];
  const name = `Dori-test-${crypto.randomUUID()}`;
  try {
    process.env["DORI_CONFIG"] = config;
    process.env["DORI_ENV_FILE"] = envFile;
    argv = taskArgv(process.execPath, cli, state, name);
  } finally {
    if (previousConfig === undefined) delete process.env["DORI_CONFIG"];
    else process.env["DORI_CONFIG"] = previousConfig;
    if (previousEnv === undefined) delete process.env["DORI_ENV_FILE"];
    else process.env["DORI_ENV_FILE"] = previousEnv;
  }
  let registered = false;
  return {
    capture, expected: { config, env: envFile, state, argv: ["serve", "--log", join(state, "serve.log")] },
    async register() { await execute(argv); registered = true; },
    async query() {
      const output = await execute(["powershell", "-NoProfile", "-NonInteractive", "-Command", `
        $task = Get-ScheduledTask -TaskName ${quote(name)} -ErrorAction Stop
        @{ limit = $task.Settings.ExecutionTimeLimit; execute = $task.Actions[0].Execute; arguments = $task.Actions[0].Arguments;
           repeats = [string]$task.Triggers[1].Repetition.Interval; repeatsFor = [string]$task.Triggers[1].Repetition.Duration; instances = [string]$task.Settings.MultipleInstances;
           user = [string]$task.Triggers[0].UserId; me = [Security.Principal.WindowsIdentity]::GetCurrent().Name;
           noBatteryStart = [bool]$task.Settings.DisallowStartIfOnBatteries; batteryStop = [bool]$task.Settings.StopIfGoingOnBatteries } | ConvertTo-Json -Compress
      `]);
      const value: unknown = JSON.parse(output);
      if (typeof value !== "object" || value === null ||
          !("limit" in value) || typeof value.limit !== "string" ||
          !("execute" in value) || typeof value.execute !== "string" ||
          !("arguments" in value) || typeof value.arguments !== "string" ||
          !("repeats" in value) || typeof value.repeats !== "string" || !("repeatsFor" in value) || typeof value.repeatsFor !== "string" ||
          !("instances" in value) || typeof value.instances !== "string" ||
          !("user" in value) || typeof value.user !== "string" || !("me" in value) || typeof value.me !== "string" ||
          !("noBatteryStart" in value) || typeof value.noBatteryStart !== "boolean" ||
          !("batteryStop" in value) || typeof value.batteryStop !== "boolean") throw new TypeError("Invalid registered task settings");
      return { limit: value.limit, execute: value.execute, arguments: value.arguments, repeats: value.repeats, repeatsFor: value.repeatsFor, instances: value.instances, user: value.user, me: value.me, noBatteryStart: value.noBatteryStart, batteryStop: value.batteryStop };
    },
    async [Symbol.asyncDispose]() {
      try {
        if (registered) await execute(["powershell", "-NoProfile", "-NonInteractive", "-Command",
          `Unregister-ScheduledTask -TaskName ${quote(name)} -Confirm:$false -ErrorAction Stop`]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  } as const;
};

test("the task script and its registration carry paths and names only as data, never as PowerShell text", () => {
  // Given instance paths holding quotes, curly quotes and shell metacharacters.
  const root = mkdtempSync(join(tmpdir(), "dori-task-data-"));
  const dir = join(root, "O'\u2019Connor & semi; $name");
  const previous = process.env["DORI_CONFIG"];
  try {
    process.env["DORI_CONFIG"] = join(dir, "chosen.json");
    // When the task script and its registration are generated.
    const argv = taskArgv("bun", join(dir, "cli.ts"), join(dir, "state"));
    const script = readFileSync(join(dir, "state", "serve-task.ps1"), "utf8");
    // Then no path text appears in either, only base64 decoded in the shell.
    for (const text of [script, argv.join(" ")]) {
      expect(text).not.toContain("Connor");
      expect(text).not.toContain("semi;");
      expect(text).toContain("FromBase64String");
    }
  } finally {
    if (previous === undefined) delete process.env["DORI_CONFIG"];
    else process.env["DORI_CONFIG"] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32")("review 2 registers an unlimited supervisor execution time", async () => {
  // Given isolated task files and a unique registration name.
  await using task = taskFixture();
  // When the production registration command creates the actual Windows task.
  await task.register();
  // Then Task Scheduler stores PT0S rather than its finite default.
  expect((await task.query()).limit).toBe("PT0S");
}, 40_000);

test.skipIf(process.platform !== "win32")("review 1 of #306 the logon trigger is this user's, and the task runs and keeps running on battery", async () => {
  // Given the production registration of an actual Windows task.
  await using task = taskFixture();
  await task.register();
  // When its trigger and settings are read back.
  const got = await task.query();
  // Then the trigger is scoped to the registering user and battery power neither blocks nor stops it.
  expect(got.user.toLowerCase().split("\\").pop()).toBe(got.me.toLowerCase().split("\\").pop());
  expect({ noBatteryStart: got.noBatteryStart, batteryStop: got.batteryStop }).toEqual({ noBatteryStart: false, batteryStop: false });
}, 40_000);

test.skipIf(process.platform !== "win32")("a killed supervisor is started again within a minute, and never beside a running one", async () => {
  // Given the production registration of an actual Windows task.
  await using task = taskFixture();
  await task.register();
  // When its triggers and settings are read back.
  const { repeats, repeatsFor, instances } = await task.query();
  // Then it is started every minute without an end, and a start while it runs is dropped.
  expect({ repeats, repeatsFor, instances }).toEqual({ repeats: "PT1M", repeatsFor: "", instances: "IgnoreNew" });
});

// A stand-in for the dori CLI that stays up: it connects to the test when it starts, and the connection closes when it dies.
const heldServe = () => {
  const root = mkdtempSync(join(tmpdir(), "dori-task-held-"));
  const state = join(root, "state");
  const cli = join(root, "cli.ts");
  const up: PromiseWithResolvers<void>[] = [Promise.withResolvers(), Promise.withResolvers()];
  const down: PromiseWithResolvers<void>[] = [Promise.withResolvers(), Promise.withResolvers()];
  const order: { end(): unknown }[] = [];
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: {
    open(socket) { up[order.push(socket) - 1]?.resolve(); },
    close(socket) { down[order.indexOf(socket)]?.resolve(); },
    data() {},
  } });
  writeFileSync(cli, `await Bun.connect({ hostname: "127.0.0.1", port: ${server.port}, socket: { data() {} } });`);
  taskArgv(process.execPath, cli, state);
  const children: Bun.Subprocess[] = [];
  const started = (argv: string[]) => {
    const child = Bun.spawn(argv, { env: process.env, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    children.push(child);
    return child;
  };
  return {
    up, down, order,
    end: (n: number) => order[n]?.end(),
    serve: () => started([process.execPath, cli, "serve", "--log", join(state, "serve.log")]),
    // as the registered action runs it; an open stdin, since conhost --headless ends at once when its input is at its end
    task: () => started(["conhost.exe", "--headless", "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(state, "serve-task.ps1")]),
    log: () => readFileSync(join(state, "serve.log"), "utf8"),
    async [Symbol.asyncDispose]() {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
      await Promise.all(order.map((_, n) => down[n]?.promise));
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  } as const;
};

test.skipIf(process.platform !== "win32")("a serve an earlier task left behind is ended before a new one starts", async () => {
  // Given a serve of this instance that outlived its task.
  await using held = heldServe();
  const left = held.serve();
  await held.up[0]?.promise;
  // When the task starts again.
  held.task();
  // Then the old one ends, and the new one is up.
  await held.down[0]?.promise;
  await held.up[1]?.promise;
  expect(held.log()).toContain(`task SERVE_LEFTOVER_ENDED pid ${left.pid}`);
  expect(held.order).toHaveLength(2);
});

test.skipIf(process.platform !== "win32")("the task ends when its serve does, so that the next minute starts it again", async () => {
  // Given a task that runs serve.
  await using held = heldServe();
  const task = held.task();
  await held.up[0]?.promise;
  // When serve ends by itself.
  held.end(0);
  // Then nothing keeps the task running.
  await task.exited;
  expect(held.order).toHaveLength(1);
});

test.skipIf(process.platform !== "win32")("serve ends with the task's console, without which it could start no herdr", async () => {
  // Given a task that runs serve.
  await using held = heldServe();
  const task = held.task();
  await held.up[0]?.promise;
  // When its conhost is killed, which is all Stop-ScheduledTask does.
  task.kill();
  // Then serve does not live on.
  await held.down[0]?.promise;
  expect(held.order).toHaveLength(1);
});

test.skipIf(process.platform !== "win32")("review 2 registered action preserves quoted instance paths without inherited environment", async () => {
  // Given an actual registered task with curly quotes and shell metacharacters in its paths.
  await using task = taskFixture();
  await task.register();
  const action = await task.query();
  const env = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !name.startsWith("DORI_")));
  // When its registered action executes under a clean logon-like environment.
  const child = Bun.spawn(["cmd", "/d", "/s", "/c", `"${action.execute} ${action.arguments}"`], {
    // an open stdin, as under the Task Scheduler: conhost --headless ends at once when its input is at its end
    env, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsVerbatimArguments: true,
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  // Then the real child receives the selected instance and exact arguments.
  expect({ code, out, err }).toMatchObject({ code: 0 });
  expect(await Bun.file(task.capture).json()).toEqual(task.expected);
}, 40_000);
