import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENT_HOOK_RPC_TIMEOUT_MS } from "@kmux/proto";
import { ensureAgentIntegrationVendor } from "@kmux/agent-integration";
import { describe, expect, it } from "vitest";

import { MAX_DIAGNOSTICS_LOG_BYTES } from "../shared/diagnostics";
import {
  prepareShellIntegrationLaunch,
  writeAgentWrapperBinaries
} from "./shellIntegration";
import { buildSessionEnv } from "./sessionEnv";

const SPAWNED_WRAPPER_TEST_TIMEOUT_MS = 30_000;
const ZSH_PATH = ["/bin/zsh", "/usr/bin/zsh"].find((path) => existsSync(path));
const ISOLATED_CHILD_ENV_KEYS = [
  "CODEX_HOME",
  "KMUX_AGENT_BIN_DIR",
  "KMUX_AGENT_HOOK_ENDPOINT",
  "KMUX_AGENT_HOOK_OUTPUT_MODE",
  "KMUX_AGENT_HOOK_TRANSPORT",
  "KMUX_AGENT_WRAPPER_BIN_DIR",
  "KMUX_AUTH_TOKEN",
  "KMUX_CLI_SESSION_FILE",
  "KMUX_DEBUG_LOG_PATH",
  "KMUX_SOCKET_PATH",
  "KMUX_USE_CODEX_HOOKS"
] as const;

function isolatedChildEnv(
  overrides: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ISOLATED_CHILD_ENV_KEYS) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

async function startAgentIntegrationRpcServer(socketPath: string) {
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline)) as {
        id?: string;
        method?: string;
        params?: { vendor?: "codex"; path?: string };
      };
      const result =
        request.method === "agent.integration.ensure" &&
        request.params?.vendor === "codex" &&
        request.params.path
          ? ensureAgentIntegrationVendor("codex", request.params.path)
          : undefined;
      socket.end(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          ...(result
            ? { result }
            : { error: { code: -32602, message: "invalid request" } })
        })}\n`
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

describe("shell integration launch preparation", () => {
  it("keeps launches unchanged when kmux shell integration is disabled", () => {
    const prepared = prepareShellIntegrationLaunch("/bin/zsh", ["-l"], {
      HOME: "/Users/test"
    });

    expect(prepared).toEqual({
      shellPath: "/bin/zsh",
      args: ["-l"],
      env: {
        HOME: "/Users/test"
      },
      requiresShellReady: false
    });
  });

  it("keeps custom-args launches unwrapped and strips internal markers", () => {
    const env = {
      KMUX_AGENT_BIN_DIR: "/tmp/kmux-agent-bin",
      __KMUX_OSC7_INSTALLED: "1",
      HOME: "/Users/test",
      KMUX_BASH_INTEGRATION_SCRIPT: "/tmp/kmux.bash",
      KMUX_ORIGINAL_HISTFILE: "/Users/test/.zsh_history",
      KMUX_SHELL_INTEGRATION: "1",
      KMUX_ZSH_WRAPPER_DIR: "/tmp/kmux-zsh-app-test"
    };
    const prepared = prepareShellIntegrationLaunch(
      "/bin/bash",
      ["-c", 'printf %s "$HOME"'],
      env
    );

    expect(prepared).toEqual({
      shellPath: "/bin/bash",
      args: ["-c", 'printf %s "$HOME"'],
      env: {
        KMUX_AGENT_BIN_DIR: "/tmp/kmux-agent-bin",
        HOME: "/Users/test"
      },
      requiresShellReady: false
    });
  });

  it("makes the stable Codex wrapper reachable without shell rc integration", () => {
    const wrapperBinDir = mkdtempSync(join(tmpdir(), "kmux-wrapper-bin-"));
    const helperBinDir = mkdtempSync(join(tmpdir(), "kmux-helper-bin-"));
    try {
      writeAgentWrapperBinaries(wrapperBinDir);
      const env = buildSessionEnv({
        baseEnv: {
          PATH: "/usr/local/bin:/usr/bin"
        },
        hookEnv: {
          KMUX_AGENT_HOOK_TRANSPORT: "local",
          KMUX_SOCKET_PATH: "/tmp/kmux.sock",
          KMUX_AGENT_BIN_DIR: helperBinDir,
          KMUX_NODE_PATH: process.execPath
        },
        sessionEnv: {
          TERM_PROGRAM: "kmux"
        },
        options: {
          agentPath: {
            helperBinDir,
            wrapperBinDir,
            prependWrapperToPath: true
          }
        }
      });
      const prepared = prepareShellIntegrationLaunch("/bin/bash", [], env, {
        enabled: false,
        agentPath: {
          helperBinDir,
          wrapperBinDir,
          prependWrapperToPath: true
        }
      });

      expect(existsSync(join(wrapperBinDir, "codex"))).toBe(true);
      expect(prepared.requiresShellReady).toBe(false);
      expect(prepared.env.KMUX_AGENT_BIN_DIR).toBe(helperBinDir);
      expect(prepared.env.PATH?.split(":")[0]).toBe(wrapperBinDir);
    } finally {
      rmSync(wrapperBinDir, { recursive: true, force: true });
      rmSync(helperBinDir, { recursive: true, force: true });
    }
  });

  it("wraps zsh launches with kmux-managed dotfiles", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "kmux-zsh-home-"));
    const fakeZdotdir = join(fakeHome, ".config", "zsh");
    mkdirSync(fakeZdotdir, { recursive: true });

    const prepared = prepareShellIntegrationLaunch(
      "/bin/zsh",
      ["-l"],
      {
        HOME: fakeHome,
        ZDOTDIR: fakeZdotdir
      },
      { enabled: true }
    );

    expect(prepared.shellPath).toBe("/bin/zsh");
    expect(prepared.args).toEqual(["-l"]);
    expect(prepared.requiresShellReady).toBe(true);
    expect(prepared.env.KMUX_SHELL_INTEGRATION).toBe("1");
    expect(prepared.env.KMUX_ORIGINAL_HISTFILE).toBe(
      join(fakeZdotdir, ".zsh_history")
    );
    expect(prepared.env.KMUX_ORIGINAL_ZDOTDIR).toBe(fakeZdotdir);
    expect(prepared.env.ZDOTDIR).toMatch(/kmux-zsh-/);

    const wrapperDir = prepared.env.ZDOTDIR;
    expect(wrapperDir).toBeTruthy();
    if (!wrapperDir) {
      throw new Error("expected ZDOTDIR wrapper to be set");
    }
    expect(prepared.env.KMUX_AGENT_BIN_DIR).toBe(join(wrapperDir, "bin"));

    const zshrcWrapper = readFileSync(join(wrapperDir, ".zshrc"), "utf8");
    expect(zshrcWrapper).toContain('source "$KMUX_ZSH_INTEGRATION_SCRIPT"');
    expect(zshrcWrapper).toContain(
      'export ZDOTDIR="${_kmux_restored_zdotdir:-$KMUX_ORIGINAL_ZDOTDIR}"'
    );
    expect(zshrcWrapper).toContain(
      'export HISTFILE="${KMUX_ORIGINAL_HISTFILE:-${_kmux_restored_zdotdir:-$KMUX_ORIGINAL_ZDOTDIR}/.zsh_history}"'
    );
    expect(existsSync(join(wrapperDir, ".zlogin"))).toBe(false);
    expect(readFileSync(join(wrapperDir, ".zshenv"), "utf8")).toContain(
      'export KMUX_ORIGINAL_ZDOTDIR="$ZDOTDIR"'
    );
    expect(readFileSync(join(wrapperDir, ".zprofile"), "utf8")).toContain(
      'export KMUX_ORIGINAL_HISTFILE="$HISTFILE"'
    );

    const integrationScript = prepared.env.KMUX_ZSH_INTEGRATION_SCRIPT;
    expect(integrationScript).toBeTruthy();
    expect(existsSync(integrationScript ?? "")).toBe(true);
    const integrationContents = readFileSync(integrationScript ?? "", "utf8");
    expect(integrationContents).toContain(
      [
        "function {",
        "  emulate -L zsh",
        "  typeset -ga precmd_functions",
        "",
        "  if (( ${precmd_functions[(I)_kmux_emit_osc7]} == 0 )); then",
        "    precmd_functions+=(_kmux_emit_osc7)",
        "  fi",
        "  if (( ${precmd_functions[(I)_kmux_emit_shell_ready]} == 0 )); then",
        "    precmd_functions+=(_kmux_emit_shell_ready)",
        "  fi",
        "}"
      ].join("\n")
    );
    expect(integrationContents).not.toContain("add-zsh-hook");
    expect(integrationContents).not.toContain("chpwd_functions");
    expect(integrationContents).not.toContain("__KMUX_LAST_OSC7_PWD");
    expect(integrationContents).toContain("_kmux_prepend_agent_bin");
    expect(integrationContents).toContain(
      'local agent_bin="${KMUX_AGENT_WRAPPER_BIN_DIR:-${KMUX_AGENT_BIN_DIR:-}}"'
    );
    expect(integrationContents).toContain("typeset -g __KMUX_OSC7_INSTALLED=1");
    expect(integrationContents).not.toContain("typeset -gx");
    const agentHookHelper = join(wrapperDir, "bin", "kmux-agent-hook");
    expect(existsSync(agentHookHelper)).toBe(true);
    const agentHookRunner = join(wrapperDir, "bin", "kmux-agent-hook.cjs");
    expect(existsSync(agentHookRunner)).toBe(true);
    expect(readFileSync(agentHookHelper, "utf8")).toContain(
      "kmux_dispatch_hook() {"
    );
    expect(readFileSync(agentHookHelper, "utf8")).toContain(
      '"$KMUX_NODE_RUNTIME" "$KMUX_AGENT_HELPER_PATH" "$@"'
    );
    expect(readFileSync(agentHookHelper, "utf8")).not.toContain(" -e ");
    expect(readFileSync(agentHookHelper, "utf8")).toContain(
      'PATH="$(kmux_filter_path "${PATH:-}")"'
    );
    expect(readFileSync(agentHookHelper, "utf8")).not.toContain(
      "KMUX_CLI_PATH"
    );
    expect(readFileSync(agentHookRunner, "utf8")).toContain(
      'method: "agent.hook"'
    );
    expect(readFileSync(agentHookRunner, "utf8")).toContain(
      'const outputJson = process.env.KMUX_AGENT_HOOK_OUTPUT_MODE === "json";'
    );
    expect(
      existsSync(join(wrapperDir, "bin", "kmux-claude-launcher.cjs"))
    ).toBe(false);
    expect(existsSync(join(wrapperDir, "bin", "claude"))).toBe(false);
    expect(existsSync(join(wrapperDir, "bin", "codex"))).toBe(true);
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      'KMUX_AGENT_HOME="${CODEX_HOME:-${HOME}/.codex}"'
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      "codex.wrapper.invoke"
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      "KMUX_DEBUG_LOG_PATH"
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      "path.isAbsolute(logPath)"
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      "fs.fchmodSync(logFile, 0o600)"
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      `const maxLogBytes = ${MAX_DIAGNOSTICS_LOG_BYTES}`
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      'TERM_SESSION_ID="${TERM_SESSION_ID:-}"'
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      'KMUX_WRAPPER_STDIN_TTY="0"'
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      'KMUX_WRAPPER_TTY_PATH="$(tty 2>/dev/null || true)"'
    );
    expect(
      readFileSync(join(wrapperDir, "bin", "codex"), "utf8")
    ).not.toContain("KMUX_OUTPUT_HOOKS_FILE");
    expect(
      readFileSync(join(wrapperDir, "bin", "codex"), "utf8")
    ).not.toContain("kmux_sync_codex_home() {");
    expect(
      readFileSync(join(wrapperDir, "bin", "codex"), "utf8")
    ).not.toContain('export CODEX_HOME="$KMUX_WRAPPER_CODEX_HOME"');
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      "KMUX_AGENT_INTEGRATION_CONTRACT_VERSION=3"
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      "kmux_has_notification_method_override() {"
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      "kmux_resolve_agent_hooks_feature() {"
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      'set -- --enable "$KMUX_AGENT_HOOKS_FEATURE" "$@"'
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      'set -- --config tui.notification_method=osc9 "$@"'
    );
    expect(readFileSync(join(wrapperDir, "bin", "codex"), "utf8")).toContain(
      'exec "$KMUX_REAL_AGENT" "$@"'
    );
    expect(existsSync(join(wrapperDir, "bin", "gemini"))).toBe(false);
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it(
    "forwards targeted termination by replacing the wrapper with Codex",
    async () => {
      const wrapperBinDir = mkdtempSync(join(tmpdir(), "kmux-wrapper-signal-"));
      const realBinDir = mkdtempSync(join(tmpdir(), "kmux-real-signal-"));
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-signal-home-"));
      const pidFile = join(fakeHome, "codex.pid");
      const realCodex = join(realBinDir, "codex");
      let child: ReturnType<typeof spawn> | null = null;
      let realPid: number | null = null;

      try {
        writeAgentWrapperBinaries(wrapperBinDir);
        writeFileSync(
          realCodex,
          [
            `#!${process.execPath}`,
            'require("node:fs").writeFileSync(process.env.KMUX_TEST_PID_FILE, String(process.pid));',
            "setInterval(() => {}, 1_000);",
            ""
          ].join("\n"),
          "utf8"
        );
        chmodSync(realCodex, 0o755);

        child = spawn(join(wrapperBinDir, "codex"), [], {
          env: isolatedChildEnv({
            HOME: fakeHome,
            CODEX_HOME: join(fakeHome, ".codex"),
            KMUX_AGENT_BIN_DIR: wrapperBinDir,
            KMUX_AGENT_WRAPPER_BIN_DIR: wrapperBinDir,
            KMUX_TEST_PID_FILE: pidFile,
            PATH: `${wrapperBinDir}:${realBinDir}:/usr/bin:/bin`
          }),
          stdio: "ignore"
        });

        for (let attempt = 0; attempt < 100 && !existsSync(pidFile); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(existsSync(pidFile)).toBe(true);
        realPid = Number(readFileSync(pidFile, "utf8"));
        expect(realPid).toBe(child.pid);

        child.kill("SIGTERM");
        await Promise.race([
          once(child, "exit"),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("wrapper did not terminate")), 2_000)
          )
        ]);
        expect(child.signalCode).toBe("SIGTERM");
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        if (realPid && realPid !== child?.pid) {
          try {
            process.kill(realPid, "SIGKILL");
          } catch {
            // The process already exited.
          }
        }
        rmSync(wrapperBinDir, { recursive: true, force: true });
        rmSync(realBinDir, { recursive: true, force: true });
        rmSync(fakeHome, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it.skipIf(!ZSH_PATH)(
    "moves the Codex wrapper back to the front after zsh startup files reorder PATH",
    async () => {
      if (!ZSH_PATH) {
        throw new Error("expected zsh to be available");
      }
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-zsh-path-home-"));
      const helperBinDir = mkdtempSync(join(tmpdir(), "kmux-zsh-path-helper-"));
      const wrapperBinDir = mkdtempSync(
        join(tmpdir(), "kmux-zsh-path-wrapper-")
      );
      const cliBinDir = mkdtempSync(join(tmpdir(), "kmux-zsh-path-cli-"));
      const realBinDir = mkdtempSync(join(tmpdir(), "kmux-zsh-path-real-"));
      const realCodex = join(realBinDir, "codex");
      const wrapperCodex = join(wrapperBinDir, "codex");
      const kmuxCli = join(cliBinDir, "kmux");

      writeFileSync(
        realCodex,
        '#!/bin/sh\nprintf "INNER_KMUX=%s\\n" "$(command -v kmux)"\n',
        "utf8"
      );
      chmodSync(realCodex, 0o755);
      writeFileSync(kmuxCli, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(kmuxCli, 0o755);
      writeFileSync(
        join(fakeHome, ".zprofile"),
        `export PATH="${realBinDir}:$PATH"\n`,
        "utf8"
      );
      writeFileSync(
        join(fakeHome, ".zshrc"),
        `export PATH="${realBinDir}:$PATH"\n`,
        "utf8"
      );
      writeAgentWrapperBinaries(wrapperBinDir);

      const agentPath = {
        helperBinDir,
        wrapperBinDir,
        cliBinDir,
        prependWrapperToPath: true
      };
      const sessionEnv = buildSessionEnv({
        baseEnv: {
          HOME: fakeHome,
          PATH: "/usr/bin:/bin",
          SHELL: ZSH_PATH
        },
        hookEnv: {
          KMUX_AGENT_HOOK_TRANSPORT: "local",
          KMUX_SOCKET_PATH: "/tmp/kmux.sock",
          KMUX_AGENT_BIN_DIR: helperBinDir,
          KMUX_NODE_PATH: process.execPath
        },
        sessionEnv: {
          TERM_PROGRAM: "kmux"
        },
        options: {
          agentPath
        }
      });
      const prepared = prepareShellIntegrationLaunch(
        ZSH_PATH,
        ["-l"],
        sessionEnv,
        {
          enabled: true,
          agentPath
        }
      );

      try {
        const child = spawn(
          prepared.shellPath,
          [
            "-lic",
            [
              'printf "RESOLVED=%s\\n" "$(whence -p codex)"',
              'printf "PATH=%s\\n" "$PATH"',
              "codex"
            ].join("; ")
          ],
          {
            env: prepared.env,
            stdio: ["ignore", "pipe", "pipe"]
          }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });

        const [exitCode] = (await once(child, "close")) as [number | null];
        expect(exitCode).toBe(0);
        expect(stderr).toBe("");

        const resolvedMatch = stdout.match(/RESOLVED=([^\r\n]+)/);
        const pathMatch = stdout.match(/PATH=([^\r\n]+)/);
        expect(resolvedMatch?.[1]).toBe(wrapperCodex);
        expect(pathMatch?.[1]).toBeTruthy();
        const pathEntries = pathMatch?.[1]?.split(":") ?? [];
        expect(pathEntries[0]).toBe(wrapperBinDir);
        expect(
          pathEntries.filter((entry) => entry === wrapperBinDir)
        ).toHaveLength(1);
        expect(pathEntries).toContain(realBinDir);
        expect(stdout).toContain(`INNER_KMUX=${kmuxCli}`);
      } finally {
        rmSync(fakeHome, { recursive: true, force: true });
        rmSync(helperBinDir, { recursive: true, force: true });
        rmSync(wrapperBinDir, { recursive: true, force: true });
        rmSync(cliBinDir, { recursive: true, force: true });
        rmSync(realBinDir, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it("recreates a missing command in the cached zsh wrapper", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "kmux-zsh-home-"));

    try {
      const first = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: fakeHome
        },
        { enabled: true }
      );
      const wrapperDir = first.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected zsh wrapper dir");
      }

      const wrapperCodex = join(wrapperDir, "bin", "codex");
      rmSync(wrapperCodex, { force: true });
      expect(existsSync(wrapperCodex)).toBe(false);

      const second = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: fakeHome
        },
        { enabled: true }
      );

      expect(second.env.ZDOTDIR).toBe(wrapperDir);
      expect(existsSync(join(wrapperDir, ".zshenv"))).toBe(true);
      expect(existsSync(join(wrapperDir, ".zprofile"))).toBe(true);
      expect(existsSync(join(wrapperDir, ".zshrc"))).toBe(true);
      expect(existsSync(join(wrapperDir, "kmux.zsh"))).toBe(true);
      expect(existsSync(join(wrapperDir, "bin", "kmux-agent-hook"))).toBe(true);
      expect(existsSync(wrapperCodex)).toBe(true);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("does not treat leaked or missing kmux ZDOTDIR values as user dotfile roots", () => {
    const missingKmuxZdotdir = join(tmpdir(), "kmux-zsh-missing");
    const prepared = prepareShellIntegrationLaunch(
      "/bin/zsh",
      ["-l"],
      {
        HOME: "/Users/test",
        ZDOTDIR: missingKmuxZdotdir
      },
      { enabled: true }
    );

    expect(prepared.env.KMUX_ORIGINAL_ZDOTDIR).toBe("/Users/test");
    expect(prepared.env.KMUX_ORIGINAL_HISTFILE).toBe(
      "/Users/test/.zsh_history"
    );
  });

  it("does not treat leaked app-scoped kmux ZDOTDIR values as user dotfile roots", () => {
    const leakedAppWrapper = join(
      tmpdir(),
      "kmux-cache",
      "shell-wrappers",
      "kmux-zsh-app-leaked"
    );
    mkdirSync(leakedAppWrapper, { recursive: true });

    try {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test",
          ZDOTDIR: leakedAppWrapper
        },
        { enabled: true }
      );

      expect(prepared.env.KMUX_ORIGINAL_ZDOTDIR).toBe("/Users/test");
      expect(prepared.env.KMUX_ORIGINAL_HISTFILE).toBe(
        "/Users/test/.zsh_history"
      );
    } finally {
      rmSync(leakedAppWrapper, { recursive: true, force: true });
    }
  });

  it("preserves explicit HISTFILE overrides when wrapping zsh", () => {
    const prepared = prepareShellIntegrationLaunch(
      "/bin/zsh",
      ["-l"],
      {
        HISTFILE: "/Users/test/.local/share/zsh/history",
        HOME: "/Users/test"
      },
      { enabled: true }
    );

    expect(prepared.env.KMUX_ORIGINAL_HISTFILE).toBe(
      "/Users/test/.local/share/zsh/history"
    );
  });

  it("wraps bash launches with a temporary home directory", () => {
    const prepared = prepareShellIntegrationLaunch(
      "/bin/bash",
      ["--login"],
      {
        HOME: "/Users/test"
      },
      { enabled: true }
    );

    expect(prepared.shellPath).toBe("/bin/bash");
    expect(prepared.args).toEqual(["--login"]);
    expect(prepared.requiresShellReady).toBe(true);
    expect(prepared.env.HOME).toMatch(/kmux-bash-/);
    expect(prepared.env.KMUX_SHELL_INTEGRATION).toBe("1");
    expect(prepared.env.KMUX_ORIGINAL_HOME).toBe("/Users/test");

    const wrapperHome = prepared.env.HOME;
    expect(wrapperHome).toBeTruthy();
    if (!wrapperHome) {
      throw new Error("expected bash wrapper home to be set");
    }
    expect(prepared.env.KMUX_AGENT_BIN_DIR).toBe(join(wrapperHome, "bin"));

    expect(readFileSync(join(wrapperHome, ".bash_profile"), "utf8")).toContain(
      'source "$KMUX_BASH_INTEGRATION_SCRIPT"'
    );
    expect(readFileSync(join(wrapperHome, ".bashrc"), "utf8")).toContain(
      'source "$KMUX_BASH_INTEGRATION_SCRIPT"'
    );

    const integrationScript = prepared.env.KMUX_BASH_INTEGRATION_SCRIPT;
    expect(integrationScript).toBeTruthy();
    expect(readFileSync(integrationScript ?? "", "utf8")).toContain(
      'PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND; }_kmux_emit_osc7"'
    );
    expect(readFileSync(integrationScript ?? "", "utf8")).toContain(
      "_kmux_prepend_agent_bin"
    );
    expect(readFileSync(integrationScript ?? "", "utf8")).toContain(
      "_kmux_emit_shell_ready"
    );
    expect(readFileSync(integrationScript ?? "", "utf8")).not.toContain(
      "__KMUX_LAST_OSC7_PWD"
    );
  });

  it(
    "moves the Codex wrapper back to the front after bash startup files reorder PATH",
    async () => {
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-bash-path-home-"));
      const helperBinDir = mkdtempSync(
        join(tmpdir(), "kmux-bash-path-helper-")
      );
      const wrapperBinDir = mkdtempSync(
        join(tmpdir(), "kmux-bash-path-wrapper-")
      );
      const realBinDir = mkdtempSync(join(tmpdir(), "kmux-bash-path-real-"));
      const realCodex = join(realBinDir, "codex");
      const wrapperCodex = join(wrapperBinDir, "codex");

      writeFileSync(realCodex, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(realCodex, 0o755);
      writeFileSync(
        join(fakeHome, ".bash_profile"),
        `export PATH=":${realBinDir}:$PATH::"\n`,
        "utf8"
      );
      writeFileSync(
        join(fakeHome, ".bashrc"),
        `export PATH="${realBinDir}:$PATH"\n`,
        "utf8"
      );
      writeAgentWrapperBinaries(wrapperBinDir);

      const agentPath = {
        helperBinDir,
        wrapperBinDir,
        prependWrapperToPath: true
      };
      const sessionEnv = buildSessionEnv({
        baseEnv: {
          HOME: fakeHome,
          PATH: "/usr/bin:/bin",
          SHELL: "/bin/bash"
        },
        hookEnv: {
          KMUX_AGENT_HOOK_TRANSPORT: "local",
          KMUX_SOCKET_PATH: "/tmp/kmux.sock",
          KMUX_AGENT_BIN_DIR: helperBinDir,
          KMUX_NODE_PATH: process.execPath
        },
        sessionEnv: {
          TERM_PROGRAM: "kmux"
        },
        options: {
          agentPath
        }
      });
      const prepared = prepareShellIntegrationLaunch(
        "/bin/bash",
        ["--login"],
        sessionEnv,
        {
          enabled: true,
          agentPath
        }
      );

      try {
        const child = spawn(
          prepared.shellPath,
          [
            "--login",
            "-i",
            "-c",
            [
              'printf "RESOLVED=%s\\n" "$(command -v codex)"',
              'printf "PATH=%s\\n" "$PATH"'
            ].join("; ")
          ],
          {
            env: prepared.env,
            stdio: ["ignore", "pipe", "pipe"]
          }
        );
        let stdout = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
        });

        const [exitCode] = (await once(child, "close")) as [number | null];
        expect(exitCode).toBe(0);

        const resolvedMatch = stdout.match(/RESOLVED=([^\r\n]+)/);
        const pathMatch = stdout.match(/PATH=([^\r\n]+)/);
        expect(resolvedMatch?.[1]).toBe(wrapperCodex);
        expect(pathMatch?.[1]).toBeTruthy();
        const pathEntries = pathMatch?.[1]?.split(":") ?? [];
        expect(pathEntries[0]).toBe(wrapperBinDir);
        expect(
          pathEntries.filter((entry) => entry === wrapperBinDir)
        ).toHaveLength(1);
        expect(pathEntries.slice(0, 3)).toEqual([
          wrapperBinDir,
          "",
          realBinDir
        ]);
        expect(pathEntries.slice(-2)).toEqual(["", ""]);
      } finally {
        rmSync(fakeHome, { recursive: true, force: true });
        rmSync(helperBinDir, { recursive: true, force: true });
        rmSync(wrapperBinDir, { recursive: true, force: true });
        rmSync(realBinDir, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it("wraps fish launches with a temporary XDG config directory", () => {
    const prepared = prepareShellIntegrationLaunch(
      "/opt/homebrew/bin/fish",
      ["-l"],
      {
        HOME: "/Users/test",
        XDG_CONFIG_HOME: "/Users/test/.config"
      },
      { enabled: true }
    );

    expect(prepared.shellPath).toBe("/opt/homebrew/bin/fish");
    expect(prepared.args).toEqual(["-l"]);
    expect(prepared.requiresShellReady).toBe(true);
    expect(prepared.env.XDG_CONFIG_HOME).toMatch(/kmux-fish-/);
    expect(prepared.env.KMUX_SHELL_INTEGRATION).toBe("1");
    expect(prepared.env.KMUX_ORIGINAL_XDG_CONFIG_HOME).toBe(
      "/Users/test/.config"
    );

    const wrapperConfigHome = prepared.env.XDG_CONFIG_HOME;
    expect(wrapperConfigHome).toBeTruthy();
    if (!wrapperConfigHome) {
      throw new Error("expected fish wrapper config root to be set");
    }
    expect(prepared.env.KMUX_AGENT_BIN_DIR).toBe(
      join(wrapperConfigHome, "bin")
    );

    expect(
      readFileSync(join(wrapperConfigHome, "fish", "config.fish"), "utf8")
    ).toContain('source "$KMUX_FISH_INTEGRATION_SCRIPT"');
    expect(
      readFileSync(join(wrapperConfigHome, "fish", "config.fish"), "utf8")
    ).toContain('for _kmux_config in "$XDG_CONFIG_HOME"/fish/conf.d/*.fish');

    const integrationScript = prepared.env.KMUX_FISH_INTEGRATION_SCRIPT;
    expect(integrationScript).toBeTruthy();
    const integrationContents = readFileSync(integrationScript ?? "", "utf8");
    expect(integrationContents).toContain("KMUX_AGENT_WRAPPER_BIN_DIR");
    expect(integrationContents).toContain("set -gx PATH $_kmux_next_path");
    expect(integrationContents).toContain(
      "function __kmux_emit_osc7 --on-event fish_prompt"
    );
    expect(integrationContents).toContain(
      "function __kmux_emit_shell_ready --on-event fish_prompt"
    );
    expect(integrationContents).toContain("set -g __KMUX_OSC7_INSTALLED 1");
    expect(integrationContents).not.toContain("__KMUX_LAST_OSC7_PWD");
    expect(integrationContents).not.toContain("set -gx __KMUX_OSC7");
  });

  it(
    "forwards raw agent hooks directly to the kmux socket",
    async () => {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test"
        },
        { enabled: true }
      );

      const wrapperDir = prepared.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected ZDOTDIR wrapper to be set");
      }

      const agentHookHelper = join(wrapperDir, "bin", "kmux-agent-hook");
      const socketDir = mkdtempSync(join(tmpdir(), "kmux-hook-test-"));
      const socketPath = join(socketDir, "hook.sock");
      let request:
        | {
            jsonrpc?: string;
            method?: string;
            params?: Record<string, unknown>;
            id?: string;
          }
        | undefined;

      const server = createServer((socket) => {
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) {
              continue;
            }
            request = JSON.parse(line) as typeof request;
            setTimeout(() => {
              socket.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: request?.id,
                  result: { ok: true }
                })}\n`
              );
              socket.end();
            }, 900);
          }
        });
        socket.on("error", () => {});
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });

      try {
        expect(AGENT_HOOK_RPC_TIMEOUT_MS).toBeGreaterThan(900);
        const startedAt = Date.now();
        const child = spawn(agentHookHelper, ["codex", "Stop"], {
          env: isolatedChildEnv({
            KMUX_AGENT_HOOK_TRANSPORT: "local",
            KMUX_AGENT_HOOK_OUTPUT_MODE: "json",
            KMUX_NODE_PATH: process.execPath,
            KMUX_SOCKET_PATH: socketPath,
            KMUX_WORKSPACE_ID: "workspace_1",
            KMUX_SURFACE_ID: "surface_1",
            KMUX_SESSION_ID: "session_1"
          }),
          stdio: ["pipe", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        child.stdin.end(JSON.stringify({ message: "Done" }));

        const [exitCode] = (await once(child, "close")) as [number | null];
        const elapsedMs = Date.now() - startedAt;
        expect(exitCode).toBe(0);
        expect(elapsedMs).toBeGreaterThanOrEqual(850);
        expect(stdout.trim()).toBe("{}");
        expect(stderr).toBe("");
        expect(request).toMatchObject({
          jsonrpc: "2.0",
          method: "agent.hook",
          params: {
            agent: "codex",
            hookEvent: "Stop",
            workspaceId: "workspace_1",
            surfaceId: "surface_1",
            sessionId: "session_1",
            payload: {
              message: "Done"
            }
          }
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it(
    "emits Antigravity-compatible fallback JSON for gating hooks",
    async () => {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test"
        },
        { enabled: true }
      );

      const wrapperDir = prepared.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected ZDOTDIR wrapper to be set");
      }

      const agentHookHelper = join(wrapperDir, "bin", "kmux-agent-hook");
      const env = isolatedChildEnv({
        KMUX_AGENT_BIN_DIR: join(wrapperDir, "bin"),
        KMUX_AGENT_HOOK_OUTPUT_MODE: "json",
        KMUX_NODE_PATH: process.execPath
      });
      const child = spawn(agentHookHelper, ["antigravity", "PreToolUse"], {
        env,
        stdio: ["pipe", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.stdin.end(
        JSON.stringify({
          toolCall: {
            name: "ask_permission"
          }
        })
      );

      const [exitCode] = (await once(child, "close")) as [number | null];

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ decision: "allow" });
      expect(stderr).toBe("");
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it(
    "diagnoses explicit, inferred, missing, incomplete, and ambiguous transports",
    async () => {
      const helperDir = mkdtempSync(join(tmpdir(), "kmux-hook-diagnose-"));
      try {
        const prepared = prepareShellIntegrationLaunch(
          "/bin/zsh",
          ["-l"],
          { HOME: "/Users/test" },
          { enabled: true }
        );
        const wrapperDir = prepared.env.ZDOTDIR;
        if (!wrapperDir) throw new Error("expected ZDOTDIR wrapper to be set");
        const helper = join(wrapperDir, "bin", "kmux-agent-hook");

        const diagnose = async (overrides: NodeJS.ProcessEnv) => {
          const env: NodeJS.ProcessEnv = {
            PATH: process.env.PATH,
            KMUX_NODE_PATH: process.execPath,
            KMUX_AGENT_BIN_DIR: join(wrapperDir, "bin"),
            ...overrides
          };
          const child = spawn(helper, ["--diagnose", "--json"], {
            env,
            stdio: ["ignore", "pipe", "pipe"]
          });
          let stdout = "";
          child.stdout.on(
            "data",
            (chunk) => (stdout += chunk.toString("utf8"))
          );
          const [code] = (await once(child, "close")) as [number | null];
          return {
            code,
            report: JSON.parse(stdout) as Record<string, unknown>
          };
        };

        await expect(
          diagnose({
            KMUX_AGENT_HOOK_TRANSPORT: "local",
            KMUX_SOCKET_PATH: join(helperDir, "kmux.sock")
          })
        ).resolves.toMatchObject({
          code: 0,
          report: { status: "ready", transport: "local" }
        });
        await expect(
          diagnose({ KMUX_SOCKET_PATH: join(helperDir, "legacy.sock") })
        ).resolves.toMatchObject({
          code: 0,
          report: { status: "ready", transport: "local", inferred: true }
        });
        await expect(diagnose({})).resolves.toMatchObject({
          code: 1,
          report: { reason: "transport-missing" }
        });
        await expect(
          diagnose({
            KMUX_AGENT_HOOK_ENDPOINT: join(helperDir, "endpoint.json")
          })
        ).resolves.toMatchObject({
          code: 1,
          report: { reason: "transport-tuple-incomplete" }
        });
        await expect(
          diagnose({
            KMUX_SOCKET_PATH: join(helperDir, "kmux.sock"),
            KMUX_AGENT_HOOK_ENDPOINT: join(helperDir, "endpoint.json"),
            KMUX_AUTH_TOKEN: "token"
          })
        ).resolves.toMatchObject({
          code: 1,
          report: { reason: "transport-ambiguous" }
        });
      } finally {
        rmSync(helperDir, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it("passes only the session file reference into the Codex tool shell configuration", () => {
    const root = mkdtempSync(join(tmpdir(), "kmux-codex-launch-"));
    try {
      const wrapperDir = join(root, "wrappers");
      writeAgentWrapperBinaries(wrapperDir);
      writeFileSync(join(root, "codex"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
        mode: 0o755
      });
      const sessionFile = join(root, "worker session.json");
      const stdout = execFileSync(
        join(wrapperDir, "codex"),
        ["resume", "thread"],
        {
          encoding: "utf8",
          env: isolatedChildEnv({
            HOME: root,
            PATH: root + ":/usr/bin:/bin",
            KMUX_CLI_SESSION_FILE: sessionFile,
            KMUX_AUTH_TOKEN: "private-worker-token"
          })
        }
      );
      const args = stdout.trimEnd().split("\n");
      const setting =
        "shell_environment_policy.set.KMUX_CLI_SESSION_FILE=" + sessionFile;
      expect(args).toContain(setting);
      expect(args[args.indexOf(setting) - 1]).toBe("--config");
      expect(args.slice(-2)).toEqual(["resume", "thread"]);
      expect(stdout).not.toContain("private-worker-token");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it(
    "forces Codex to use osc9 notifications unless the caller overrides it",
    async () => {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test"
        },
        { enabled: true }
      );

      const wrapperDir = prepared.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected ZDOTDIR wrapper to be set");
      }

      const wrapperCodex = join(wrapperDir, "bin", "codex");
      const fakeCodexDir = mkdtempSync(join(tmpdir(), "kmux-fake-codex-"));
      const fakeCodex = join(fakeCodexDir, "codex");
      const capturePath = join(fakeCodexDir, "argv.txt");
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-fake-home-"));

      writeFileSync(
        fakeCodex,
        [
          "#!/bin/sh",
          'capture_path="${KMUX_CAPTURE_ARGS_FILE:?}"',
          ': >"$capture_path"',
          'for arg in "$@"; do',
          '  printf "%s\\n" "$arg" >>"$capture_path"',
          "done",
          "exit 0",
          ""
        ].join("\n"),
        "utf8"
      );
      chmodSync(fakeCodex, 0o755);
      ensureAgentIntegrationVendor(
        "codex",
        join(fakeHome, ".codex", "hooks.json")
      );

      async function runWrapper(args: string[]): Promise<string[]> {
        const child = spawn(wrapperCodex, args, {
          env: isolatedChildEnv({
            HOME: fakeHome,
            PATH: `${fakeCodexDir}:${process.env.PATH ?? ""}`,
            KMUX_CAPTURE_ARGS_FILE: capturePath,
            KMUX_NODE_PATH: process.execPath,
            TERM_PROGRAM: "kmux"
          }),
          stdio: ["ignore", "pipe", "pipe"]
        });

        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });

        const [exitCode] = (await once(child, "close")) as [number | null];
        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        return readFileSync(capturePath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
      }

      try {
        const defaultArgs = await runWrapper(["status"]);
        expect(defaultArgs).toEqual([
          "--config",
          "tui.notification_method=osc9",
          "--enable",
          "codex_hooks",
          "status"
        ]);

        const explicitArgs = await runWrapper([
          "--config",
          "tui.notification_method=bel",
          "status"
        ]);
        expect(explicitArgs).toEqual([
          "--enable",
          "codex_hooks",
          "--config",
          "tui.notification_method=bel",
          "status"
        ]);
      } finally {
        rmSync(fakeCodexDir, { recursive: true, force: true });
        rmSync(fakeHome, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it(
    "bounds and secures diagnostics written by the Codex wrapper",
    async () => {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test"
        },
        { enabled: true }
      );

      const wrapperDir = prepared.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected ZDOTDIR wrapper to be set");
      }

      const wrapperCodex = join(wrapperDir, "bin", "codex");
      const fakeCodexDir = mkdtempSync(join(tmpdir(), "kmux-fake-codex-"));
      const fakeCodex = join(fakeCodexDir, "codex");
      const logPath = join(fakeCodexDir, "kmux-debug.log");
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-fake-home-"));

      writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(fakeCodex, 0o755);
      ensureAgentIntegrationVendor(
        "codex",
        join(fakeHome, ".codex", "hooks.json")
      );
      writeFileSync(logPath, "stale-wrapper-record\n", { mode: 0o644 });
      truncateSync(logPath, MAX_DIAGNOSTICS_LOG_BYTES);
      chmodSync(logPath, 0o644);

      try {
        const child = spawn(wrapperCodex, ["status"], {
          env: isolatedChildEnv({
            HOME: fakeHome,
            PATH: `${fakeCodexDir}:${process.env.PATH ?? ""}`,
            KMUX_DEBUG_LOG_PATH: logPath,
            KMUX_NODE_PATH: process.execPath,
            TERM_PROGRAM: "kmux"
          }),
          stdio: ["ignore", "pipe", "pipe"]
        });

        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        const [exitCode] = (await once(child, "close")) as [number | null];

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        const contents = readFileSync(logPath, "utf8");
        expect(contents).toContain('"scope":"codex.wrapper.invoke"');
        expect(contents).not.toContain("stale-wrapper-record");
        expect(statSync(logPath).size).toBeLessThan(MAX_DIAGNOSTICS_LOG_BYTES);
        expect(statSync(logPath).mode & 0o777).toBe(0o600);
      } finally {
        rmSync(fakeCodexDir, { recursive: true, force: true });
        rmSync(fakeHome, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it(
    "selects the Codex hooks feature flag from the installed Codex version",
    async () => {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test"
        },
        { enabled: true }
      );

      const wrapperDir = prepared.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected ZDOTDIR wrapper to be set");
      }

      const wrapperCodex = join(wrapperDir, "bin", "codex");
      const fakeCodexDir = mkdtempSync(join(tmpdir(), "kmux-fake-codex-"));
      const fakeCodex = join(fakeCodexDir, "codex");
      const capturePath = join(fakeCodexDir, "argv.txt");
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-fake-home-"));

      writeFileSync(
        fakeCodex,
        [
          "#!/bin/sh",
          'if [ "${1:-}" = "--version" ]; then',
          '  if [ "${KMUX_FAKE_CODEX_VERSION_FAIL:-0}" = "1" ]; then',
          "    exit 2",
          "  fi",
          '  printf "%s\\n" "${KMUX_FAKE_CODEX_VERSION_OUTPUT:-}"',
          "  exit 0",
          "fi",
          'capture_path="${KMUX_CAPTURE_ARGS_FILE:?}"',
          ': >"$capture_path"',
          'for arg in "$@"; do',
          '  printf "%s\\n" "$arg" >>"$capture_path"',
          "done",
          "exit 0",
          ""
        ].join("\n"),
        "utf8"
      );
      chmodSync(fakeCodex, 0o755);
      ensureAgentIntegrationVendor(
        "codex",
        join(fakeHome, ".codex", "hooks.json")
      );

      async function runWrapper(
        versionOutput: string,
        extraEnv: Record<string, string> = {}
      ): Promise<string[]> {
        const child = spawn(wrapperCodex, ["status"], {
          env: isolatedChildEnv({
            ...extraEnv,
            HOME: fakeHome,
            PATH: `${fakeCodexDir}:${process.env.PATH ?? ""}`,
            KMUX_CAPTURE_ARGS_FILE: capturePath,
            KMUX_FAKE_CODEX_VERSION_OUTPUT: versionOutput,
            KMUX_NODE_PATH: process.execPath,
            TERM_PROGRAM: "kmux"
          }),
          stdio: ["ignore", "pipe", "pipe"]
        });

        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });

        const [exitCode] = (await once(child, "close")) as [number | null];
        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        return readFileSync(capturePath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
      }

      try {
        await expect(runWrapper("codex-cli 0.128.0")).resolves.toEqual([
          "--config",
          "tui.notification_method=osc9",
          "--enable",
          "codex_hooks",
          "status"
        ]);
        await expect(runWrapper("codex-cli 0.129.0")).resolves.toEqual([
          "--config",
          "tui.notification_method=osc9",
          "--enable",
          "hooks",
          "status"
        ]);
        await expect(runWrapper("codex-cli dev")).resolves.toEqual([
          "--config",
          "tui.notification_method=osc9",
          "--enable",
          "codex_hooks",
          "status"
        ]);
        await expect(
          runWrapper("", { KMUX_FAKE_CODEX_VERSION_FAIL: "1" })
        ).resolves.toEqual([
          "--config",
          "tui.notification_method=osc9",
          "--enable",
          "codex_hooks",
          "status"
        ]);
      } finally {
        rmSync(fakeCodexDir, { recursive: true, force: true });
        rmSync(fakeHome, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it(
    "does not rewrite unchanged Codex hooks.json across repeated wrapper runs",
    async () => {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test"
        },
        { enabled: true }
      );

      const wrapperDir = prepared.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected ZDOTDIR wrapper to be set");
      }

      const wrapperCodex = join(wrapperDir, "bin", "codex");
      const agentBinDir = join(wrapperDir, "bin");
      const fakeCodexDir = mkdtempSync(join(tmpdir(), "kmux-fake-codex-"));
      const fakeCodex = join(fakeCodexDir, "codex");
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-fake-home-"));
      const customCodexHome = join(fakeHome, "custom-codex-home");
      const hooksPath = join(customCodexHome, "hooks.json");
      const socketPath = join(fakeHome, "agent-integration.sock");
      const capturePath = join(fakeCodexDir, "argv.txt");
      mkdirSync(customCodexHome, { recursive: true });
      writeFileSync(
        hooksPath,
        JSON.stringify(
          {
            hooks: {
              UserPromptSubmit: [
                {
                  matcher: "user-submit",
                  hooks: [
                    {
                      type: "command",
                      command: "echo user-prompt-submit"
                    },
                    {
                      type: "command",
                      command:
                        "KMUX_MANAGED_CODEX_HOOK=1; kmux-agent-hook codex UserPromptSubmit || true"
                    }
                  ]
                }
              ],
              Stop: [
                {
                  matcher: "user-stop",
                  hooks: [
                    {
                      type: "command",
                      command: "echo user-stop"
                    },
                    {
                      type: "command",
                      command:
                        "KMUX_MANAGED_CODEX_HOOK=1; kmux-agent-hook codex Stop || true"
                    }
                  ]
                }
              ]
            }
          },
          null,
          2
        ),
        "utf8"
      );

      writeFileSync(
        fakeCodex,
        [
          "#!/bin/sh",
          'capture_path="${KMUX_CAPTURE_ARGS_FILE:?}"',
          ': >"$capture_path"',
          'for arg in "$@"; do',
          '  printf "%s\\n" "$arg" >>"$capture_path"',
          "done",
          "exit 0",
          ""
        ].join("\n"),
        "utf8"
      );
      chmodSync(fakeCodex, 0o755);
      const server = await startAgentIntegrationRpcServer(socketPath);

      async function runWrapper(): Promise<void> {
        const child = spawn(wrapperCodex, ["status"], {
          env: isolatedChildEnv({
            HOME: fakeHome,
            CODEX_HOME: customCodexHome,
            PATH: `${fakeCodexDir}:${process.env.PATH ?? ""}`,
            KMUX_CAPTURE_ARGS_FILE: capturePath,
            KMUX_AGENT_BIN_DIR: agentBinDir,
            KMUX_AGENT_HOOK_TRANSPORT: "local",
            KMUX_SOCKET_PATH: socketPath,
            KMUX_NODE_PATH: process.execPath,
            TERM_PROGRAM: "kmux"
          }),
          stdio: ["ignore", "pipe", "pipe"]
        });
        const [exitCode] = (await once(child, "close")) as [number | null];
        expect(exitCode).toBe(0);
      }

      try {
        await runWrapper();
        const firstContents = readFileSync(hooksPath, "utf8");
        const firstHooks = JSON.parse(firstContents) as {
          hooks: Record<
            string,
            Array<{
              matcher?: string;
              hooks?: Array<{ command?: string }>;
            }>
          >;
        };
        expect(firstHooks.hooks.UserPromptSubmit).toHaveLength(1);
        expect(firstHooks.hooks.UserPromptSubmit[0].matcher).toBe(
          "user-submit"
        );
        expect(firstHooks.hooks.UserPromptSubmit[0].hooks?.[0].command).toBe(
          "echo user-prompt-submit"
        );
        expect(firstHooks.hooks.UserPromptSubmit[0].hooks).toHaveLength(1);
        expect(firstHooks.hooks.SessionStart).toHaveLength(1);
        expect(firstHooks.hooks.PermissionRequest).toHaveLength(1);
        expect(firstHooks.hooks.Stop).toHaveLength(2);
        expect(firstHooks.hooks.Stop[0].matcher).toBe("user-stop");
        expect(firstHooks.hooks.Stop[0].hooks).toEqual([
          expect.objectContaining({
            command: "echo user-stop"
          })
        ]);
        expect(firstHooks.hooks.Stop[1].hooks?.[0].command).toContain(
          "KMUX_MANAGED_CODEX_HOOK=1"
        );
        const firstMtimeMs = statSync(hooksPath).mtimeMs;
        await new Promise((resolve) => setTimeout(resolve, 25));
        await runWrapper();
        expect(readFileSync(hooksPath, "utf8")).toBe(firstContents);
        expect(statSync(hooksPath).mtimeMs).toBe(firstMtimeMs);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(fakeCodexDir, { recursive: true, force: true });
        rmSync(fakeHome, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );

  it(
    "leaves invalid Codex hooks.json untouched and skips Codex hooks enablement",
    async () => {
      const prepared = prepareShellIntegrationLaunch(
        "/bin/zsh",
        ["-l"],
        {
          HOME: "/Users/test"
        },
        { enabled: true }
      );

      const wrapperDir = prepared.env.ZDOTDIR;
      expect(wrapperDir).toBeTruthy();
      if (!wrapperDir) {
        throw new Error("expected ZDOTDIR wrapper to be set");
      }

      const wrapperCodex = join(wrapperDir, "bin", "codex");
      const agentBinDir = join(wrapperDir, "bin");
      const fakeCodexDir = mkdtempSync(join(tmpdir(), "kmux-fake-codex-"));
      const fakeCodex = join(fakeCodexDir, "codex");
      const fakeHome = mkdtempSync(join(tmpdir(), "kmux-fake-home-"));
      const hooksDir = join(fakeHome, ".codex");
      const hooksPath = join(hooksDir, "hooks.json");
      const socketPath = join(fakeHome, "agent-integration.sock");
      const capturePath = join(fakeCodexDir, "argv.txt");

      writeFileSync(
        fakeCodex,
        [
          "#!/bin/sh",
          'capture_path="${KMUX_CAPTURE_ARGS_FILE:?}"',
          ': >"$capture_path"',
          'for arg in "$@"; do',
          '  printf "%s\\n" "$arg" >>"$capture_path"',
          "done",
          "exit 0",
          ""
        ].join("\n"),
        "utf8"
      );
      chmodSync(fakeCodex, 0o755);

      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(hooksPath, "{broken json\n", "utf8");
      const server = await startAgentIntegrationRpcServer(socketPath);

      try {
        const child = spawn(wrapperCodex, ["status"], {
          env: isolatedChildEnv({
            HOME: fakeHome,
            PATH: `${fakeCodexDir}:${process.env.PATH ?? ""}`,
            KMUX_CAPTURE_ARGS_FILE: capturePath,
            KMUX_AGENT_BIN_DIR: agentBinDir,
            KMUX_AGENT_HOOK_TRANSPORT: "local",
            KMUX_SOCKET_PATH: socketPath,
            KMUX_NODE_PATH: process.execPath,
            TERM_PROGRAM: "kmux"
          }),
          stdio: ["ignore", "pipe", "pipe"]
        });

        const [exitCode] = (await once(child, "close")) as [number | null];
        expect(exitCode).toBe(0);
        expect(readFileSync(hooksPath, "utf8")).toBe("{broken json\n");
        expect(
          readFileSync(capturePath, "utf8").trim().split("\n").filter(Boolean)
        ).toEqual(["--config", "tui.notification_method=osc9", "status"]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(fakeCodexDir, { recursive: true, force: true });
        rmSync(fakeHome, { recursive: true, force: true });
      }
    },
    SPAWNED_WRAPPER_TEST_TIMEOUT_MS
  );
});
