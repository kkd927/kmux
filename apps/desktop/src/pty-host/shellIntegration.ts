import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { AGENT_HOOK_RPC_TIMEOUT_MS } from "@kmux/proto";
import { GENERATED_AGENT_HOOK_RESPONSES } from "@kmux/agents/generated-hook-responses";
import {
  CLI_SESSION_CONFIG_ARGS,
  GENERATED_AGENT_COMMAND_WRAPPERS
} from "@kmux/agents/generated-command-wrappers";
import type { ResolvedAgentCommandWrapperDefinition } from "@kmux/agents";

import { MAX_DIAGNOSTICS_LOG_BYTES } from "../shared/diagnostics";
import type { ShellLaunchPolicy } from "../shared/ptyProtocol";

export const KMUX_ZSH_WRAPPER_DIR_ENV = "KMUX_ZSH_WRAPPER_DIR";
export const KMUX_AGENT_WRAPPER_BIN_DIR_ENV = "KMUX_AGENT_WRAPPER_BIN_DIR";
export const SHELL_READY_OSC = 6972;
export const SHELL_READY_OSC_PAYLOAD = "shell.ready";

export interface PreparedShellLaunch {
  shellPath: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  requiresShellReady: boolean;
}

export interface PrepareShellIntegrationLaunchOptions {
  enabled?: boolean;
  agentPath?: ShellLaunchPolicy["agentPath"];
}

let cachedZshWrapperDir: string | null = null;
let cachedBashWrapperDir: string | null = null;
let cachedFishWrapperDir: string | null = null;
let cachedZshWrapperDirHasLegacyAgentBin = false;
let cachedBashWrapperDirHasLegacyAgentBin = false;
let cachedFishWrapperDirHasLegacyAgentBin = false;
let cleanupRegistered = false;
const SHELL_INTEGRATION_ENV_KEYS = [
  "KMUX_BASH_INTEGRATION_SCRIPT",
  "KMUX_FISH_INTEGRATION_SCRIPT",
  "KMUX_ORIGINAL_HISTFILE",
  "KMUX_ORIGINAL_HOME",
  "KMUX_ORIGINAL_XDG_CONFIG_HOME",
  "KMUX_ORIGINAL_ZDOTDIR",
  "KMUX_SHELL_INTEGRATION",
  "KMUX_ZSH_INTEGRATION_SCRIPT",
  KMUX_ZSH_WRAPPER_DIR_ENV,
  "__KMUX_LAST_OSC7_PWD",
  "__KMUX_OSC7_HOST",
  "__KMUX_OSC7_INSTALLED",
  "__KMUX_SHELL_READY_EMITTED"
] as const;

export function prepareShellIntegrationLaunch(
  shellPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options: PrepareShellIntegrationLaunchOptions = {}
): PreparedShellLaunch {
  const shellIntegrationEnv = stripShellIntegrationEnv(env);

  if (!options.enabled) {
    return {
      shellPath,
      args,
      env: shellIntegrationEnv,
      requiresShellReady: false
    };
  }

  switch (basename(shellPath).toLowerCase()) {
    case "zsh":
      return prepareZshShellLaunch(
        shellPath,
        args,
        shellIntegrationEnv,
        options.agentPath
      );
    case "bash":
      return prepareBashShellLaunch(
        shellPath,
        args,
        shellIntegrationEnv,
        options.agentPath
      );
    case "fish":
      return prepareFishShellLaunch(
        shellPath,
        args,
        shellIntegrationEnv,
        options.agentPath
      );
    default:
      return {
        shellPath,
        args,
        env: shellIntegrationEnv,
        requiresShellReady: false
      };
  }
}

function stripShellIntegrationEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let nextEnv: NodeJS.ProcessEnv | null = null;
  for (const key of SHELL_INTEGRATION_ENV_KEYS) {
    if (env[key] !== undefined) {
      nextEnv ??= { ...env };
      delete nextEnv[key];
    }
  }
  return nextEnv ?? env;
}

function prepareZshShellLaunch(
  shellPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  agentPath?: ShellLaunchPolicy["agentPath"]
): PreparedShellLaunch {
  const homeDir = env.HOME?.trim();
  if (!homeDir) {
    return {
      shellPath,
      args,
      env,
      requiresShellReady: false
    };
  }

  const wrapperDir = ensureZshWrapperDir({
    includeLegacyAgentBin: !agentPath
  });
  const resolvedAgentPath = resolveIntegrationAgentPath(wrapperDir, agentPath);
  const originalZdotdir = resolveOriginalZdotdir(env.ZDOTDIR, homeDir);

  return {
    shellPath,
    args,
    env: {
      ...env,
      KMUX_AGENT_BIN_DIR: resolvedAgentPath.helperBinDir,
      [KMUX_AGENT_WRAPPER_BIN_DIR_ENV]: resolvedAgentPath.wrapperBinDir,
      KMUX_ORIGINAL_HISTFILE:
        env.HISTFILE?.trim() || join(originalZdotdir, ".zsh_history"),
      KMUX_SHELL_INTEGRATION: "1",
      KMUX_ORIGINAL_ZDOTDIR: originalZdotdir,
      KMUX_ZSH_INTEGRATION_SCRIPT: join(wrapperDir, "kmux.zsh"),
      ZDOTDIR: wrapperDir
    },
    requiresShellReady: true
  };
}

function prepareBashShellLaunch(
  shellPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  agentPath?: ShellLaunchPolicy["agentPath"]
): PreparedShellLaunch {
  const homeDir = env.HOME?.trim();
  if (!homeDir) {
    return {
      shellPath,
      args,
      env,
      requiresShellReady: false
    };
  }

  const wrapperDir = ensureBashWrapperDir({
    includeLegacyAgentBin: !agentPath
  });
  const resolvedAgentPath = resolveIntegrationAgentPath(wrapperDir, agentPath);

  return {
    shellPath,
    args,
    env: {
      ...env,
      HOME: wrapperDir,
      KMUX_AGENT_BIN_DIR: resolvedAgentPath.helperBinDir,
      [KMUX_AGENT_WRAPPER_BIN_DIR_ENV]: resolvedAgentPath.wrapperBinDir,
      KMUX_BASH_INTEGRATION_SCRIPT: join(wrapperDir, "kmux.bash"),
      KMUX_SHELL_INTEGRATION: "1",
      KMUX_ORIGINAL_HOME: homeDir
    },
    requiresShellReady: true
  };
}

function prepareFishShellLaunch(
  shellPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  agentPath?: ShellLaunchPolicy["agentPath"]
): PreparedShellLaunch {
  const homeDir = env.HOME?.trim();
  if (!homeDir) {
    return {
      shellPath,
      args,
      env,
      requiresShellReady: false
    };
  }

  const wrapperDir = ensureFishWrapperDir({
    includeLegacyAgentBin: !agentPath
  });
  const resolvedAgentPath = resolveIntegrationAgentPath(wrapperDir, agentPath);

  return {
    shellPath,
    args,
    env: {
      ...env,
      KMUX_AGENT_BIN_DIR: resolvedAgentPath.helperBinDir,
      [KMUX_AGENT_WRAPPER_BIN_DIR_ENV]: resolvedAgentPath.wrapperBinDir,
      KMUX_FISH_INTEGRATION_SCRIPT: join(wrapperDir, "fish", "kmux.fish"),
      KMUX_ORIGINAL_XDG_CONFIG_HOME:
        env.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config"),
      KMUX_SHELL_INTEGRATION: "1",
      XDG_CONFIG_HOME: wrapperDir
    },
    requiresShellReady: true
  };
}

function resolveIntegrationAgentPath(
  wrapperDir: string,
  agentPath: ShellLaunchPolicy["agentPath"] | undefined
): Pick<ShellLaunchPolicy["agentPath"], "helperBinDir" | "wrapperBinDir"> {
  if (agentPath) {
    return {
      helperBinDir: agentPath.helperBinDir,
      wrapperBinDir: agentPath.wrapperBinDir
    };
  }
  const legacyBinDir = join(wrapperDir, "bin");
  return {
    helperBinDir: legacyBinDir,
    wrapperBinDir: legacyBinDir
  };
}

function ensureZshWrapperDir(
  options: { includeLegacyAgentBin?: boolean } = {}
): string {
  const includeLegacyAgentBin = options.includeLegacyAgentBin === true;
  if (cachedZshWrapperDir) {
    const shouldIncludeLegacyAgentBin =
      includeLegacyAgentBin || cachedZshWrapperDirHasLegacyAgentBin;
    if (
      !isZshWrapperDirReady(cachedZshWrapperDir, {
        includeLegacyAgentBin: shouldIncludeLegacyAgentBin
      })
    ) {
      writeZshWrapperFiles(cachedZshWrapperDir, {
        includeLegacyAgentBin: shouldIncludeLegacyAgentBin
      });
    } else if (includeLegacyAgentBin && !cachedZshWrapperDirHasLegacyAgentBin) {
      writeLegacyAgentBin(cachedZshWrapperDir);
    }
    cachedZshWrapperDirHasLegacyAgentBin =
      cachedZshWrapperDirHasLegacyAgentBin || includeLegacyAgentBin;
    return cachedZshWrapperDir;
  }

  const configuredWrapperDir = process.env[KMUX_ZSH_WRAPPER_DIR_ENV]?.trim();
  const wrapperDir =
    configuredWrapperDir || mkdtempSync(join(tmpdir(), "kmux-zsh-"));
  writeZshWrapperFiles(wrapperDir, {
    includeLegacyAgentBin
  });

  cachedZshWrapperDir = wrapperDir;
  cachedZshWrapperDirHasLegacyAgentBin = includeLegacyAgentBin;
  if (!configuredWrapperDir) {
    registerCleanup();
  }
  return wrapperDir;
}

function writeZshWrapperFiles(
  wrapperDir: string,
  options: { includeLegacyAgentBin?: boolean } = {}
): void {
  mkdirSync(wrapperDir, { recursive: true });
  if (options.includeLegacyAgentBin) {
    writeLegacyAgentBin(wrapperDir);
  }
  writeFileSync(
    join(wrapperDir, ".zshenv"),
    buildZshWrapper(".zshenv"),
    "utf8"
  );
  writeFileSync(
    join(wrapperDir, ".zprofile"),
    buildZshWrapper(".zprofile"),
    "utf8"
  );
  writeFileSync(
    join(wrapperDir, ".zshrc"),
    buildZshWrapper(".zshrc", {
      restoreOriginalZdotdir: true,
      sourceIntegrationScript: true
    }),
    "utf8"
  );
  writeFileSync(
    join(wrapperDir, "kmux.zsh"),
    buildZshIntegrationScript(),
    "utf8"
  );
}

function isZshWrapperDirReady(
  wrapperDir: string,
  options: { includeLegacyAgentBin?: boolean } = {}
): boolean {
  return (
    existsSync(join(wrapperDir, ".zshenv")) &&
    existsSync(join(wrapperDir, ".zprofile")) &&
    existsSync(join(wrapperDir, ".zshrc")) &&
    existsSync(join(wrapperDir, "kmux.zsh")) &&
    (!options.includeLegacyAgentBin ||
      (existsSync(join(wrapperDir, "bin", "kmux-agent-hook")) &&
        existsSync(join(wrapperDir, "bin", "kmux-agent-hook.cjs")) &&
        agentCommandWrappersReady(wrapperDir)))
  );
}

function resolveOriginalZdotdir(
  configuredZdotdir: string | undefined,
  homeDir: string
): string {
  const candidate = configuredZdotdir?.trim();
  if (!candidate) {
    return homeDir;
  }
  if (isKmuxZshWrapperDir(candidate) || !existsSync(candidate)) {
    return homeDir;
  }
  return candidate;
}

function isKmuxZshWrapperDir(candidate: string): boolean {
  const trimmed = candidate.trim().replace(/\/+$/, "");
  if (!basename(trimmed).startsWith("kmux-zsh-")) {
    return false;
  }
  const configuredWrapperDir = process.env[
    KMUX_ZSH_WRAPPER_DIR_ENV
  ]?.trim().replace(/\/+$/, "");
  if (configuredWrapperDir && trimmed === configuredWrapperDir) {
    return true;
  }
  if (basename(trimmed).startsWith("kmux-zsh-app-")) {
    return true;
  }
  const tmpRoot = tmpdir().replace(/\/+$/, "");
  return trimmed === tmpRoot || trimmed.startsWith(`${tmpRoot}/`);
}

function ensureBashWrapperDir(
  options: { includeLegacyAgentBin?: boolean } = {}
): string {
  const includeLegacyAgentBin = options.includeLegacyAgentBin === true;
  if (cachedBashWrapperDir) {
    const shouldIncludeLegacyAgentBin =
      includeLegacyAgentBin || cachedBashWrapperDirHasLegacyAgentBin;
    if (
      !isBashWrapperDirReady(cachedBashWrapperDir, {
        includeLegacyAgentBin: shouldIncludeLegacyAgentBin
      })
    ) {
      writeBashWrapperFiles(cachedBashWrapperDir, {
        includeLegacyAgentBin: shouldIncludeLegacyAgentBin
      });
    } else if (
      includeLegacyAgentBin &&
      !cachedBashWrapperDirHasLegacyAgentBin
    ) {
      writeLegacyAgentBin(cachedBashWrapperDir);
    }
    cachedBashWrapperDirHasLegacyAgentBin =
      cachedBashWrapperDirHasLegacyAgentBin || includeLegacyAgentBin;
    return cachedBashWrapperDir;
  }

  const wrapperDir = mkdtempSync(join(tmpdir(), "kmux-bash-"));
  writeBashWrapperFiles(wrapperDir, { includeLegacyAgentBin });

  cachedBashWrapperDir = wrapperDir;
  cachedBashWrapperDirHasLegacyAgentBin = includeLegacyAgentBin;
  registerCleanup();
  return wrapperDir;
}

function writeBashWrapperFiles(
  wrapperDir: string,
  options: { includeLegacyAgentBin?: boolean } = {}
): void {
  mkdirSync(wrapperDir, { recursive: true });
  if (options.includeLegacyAgentBin) {
    writeLegacyAgentBin(wrapperDir);
  }
  writeFileSync(
    join(wrapperDir, ".bash_profile"),
    buildBashProfileWrapper(),
    "utf8"
  );
  writeFileSync(join(wrapperDir, ".bashrc"), buildBashRcWrapper(), "utf8");
  writeFileSync(
    join(wrapperDir, "kmux.bash"),
    buildBashIntegrationScript(),
    "utf8"
  );
}

function isBashWrapperDirReady(
  wrapperDir: string,
  options: { includeLegacyAgentBin?: boolean } = {}
): boolean {
  return (
    existsSync(join(wrapperDir, ".bash_profile")) &&
    existsSync(join(wrapperDir, ".bashrc")) &&
    existsSync(join(wrapperDir, "kmux.bash")) &&
    (!options.includeLegacyAgentBin ||
      (existsSync(join(wrapperDir, "bin", "kmux-agent-hook")) &&
        existsSync(join(wrapperDir, "bin", "kmux-agent-hook.cjs")) &&
        agentCommandWrappersReady(wrapperDir)))
  );
}

function ensureFishWrapperDir(
  options: { includeLegacyAgentBin?: boolean } = {}
): string {
  const includeLegacyAgentBin = options.includeLegacyAgentBin === true;
  if (cachedFishWrapperDir) {
    const shouldIncludeLegacyAgentBin =
      includeLegacyAgentBin || cachedFishWrapperDirHasLegacyAgentBin;
    if (
      !isFishWrapperDirReady(cachedFishWrapperDir, {
        includeLegacyAgentBin: shouldIncludeLegacyAgentBin
      })
    ) {
      writeFishWrapperFiles(cachedFishWrapperDir, {
        includeLegacyAgentBin: shouldIncludeLegacyAgentBin
      });
    } else if (
      includeLegacyAgentBin &&
      !cachedFishWrapperDirHasLegacyAgentBin
    ) {
      writeLegacyAgentBin(cachedFishWrapperDir);
    }
    cachedFishWrapperDirHasLegacyAgentBin =
      cachedFishWrapperDirHasLegacyAgentBin || includeLegacyAgentBin;
    return cachedFishWrapperDir;
  }

  const wrapperDir = mkdtempSync(join(tmpdir(), "kmux-fish-"));
  writeFishWrapperFiles(wrapperDir, { includeLegacyAgentBin });

  cachedFishWrapperDir = wrapperDir;
  cachedFishWrapperDirHasLegacyAgentBin = includeLegacyAgentBin;
  registerCleanup();
  return wrapperDir;
}

function writeFishWrapperFiles(
  wrapperDir: string,
  options: { includeLegacyAgentBin?: boolean } = {}
): void {
  mkdirSync(wrapperDir, { recursive: true });
  if (options.includeLegacyAgentBin) {
    writeLegacyAgentBin(wrapperDir);
  }
  const fishConfigDir = join(wrapperDir, "fish");
  mkdirSync(fishConfigDir, { recursive: true });
  writeFileSync(join(fishConfigDir, "config.fish"), buildFishWrapper(), "utf8");
  writeFileSync(
    join(fishConfigDir, "kmux.fish"),
    buildFishIntegrationScript(),
    "utf8"
  );
}

function isFishWrapperDirReady(
  wrapperDir: string,
  options: { includeLegacyAgentBin?: boolean } = {}
): boolean {
  return (
    existsSync(join(wrapperDir, "fish", "config.fish")) &&
    existsSync(join(wrapperDir, "fish", "kmux.fish")) &&
    (!options.includeLegacyAgentBin ||
      (existsSync(join(wrapperDir, "bin", "kmux-agent-hook")) &&
        existsSync(join(wrapperDir, "bin", "kmux-agent-hook.cjs")) &&
        agentCommandWrappersReady(wrapperDir)))
  );
}

function agentCommandWrappersReady(wrapperDir: string): boolean {
  return GENERATED_AGENT_COMMAND_WRAPPERS.every((wrapper) =>
    existsSync(join(wrapperDir, "bin", wrapper.executable))
  );
}

function registerCleanup(): void {
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.on("exit", () => {
      if (cachedZshWrapperDir) {
        rmSync(cachedZshWrapperDir, { force: true, recursive: true });
      }
      if (cachedBashWrapperDir) {
        rmSync(cachedBashWrapperDir, { force: true, recursive: true });
      }
      if (cachedFishWrapperDir) {
        rmSync(cachedFishWrapperDir, { force: true, recursive: true });
      }
    });
  }
}

export function writeAgentHookHelpers(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  writeExecutableFile(
    join(binDir, "kmux-agent-hook"),
    buildAgentHookHelperScript()
  );
  writeFileSync(
    join(binDir, "kmux-agent-hook.cjs"),
    buildAgentHookRunnerScript(),
    "utf8"
  );
}

export function writeAgentWrapperBinaries(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  for (const wrapper of GENERATED_AGENT_COMMAND_WRAPPERS) {
    writeExecutableFile(
      join(binDir, wrapper.executable),
      buildVersionGatedAgentWrapperScript(wrapper)
    );
  }
}

function writeLegacyAgentBin(wrapperDir: string): void {
  const binDir = join(wrapperDir, "bin");
  writeAgentHookHelpers(binDir);
  writeAgentWrapperBinaries(binDir);
}

function writeExecutableFile(path: string, contents: string): void {
  writeFileSync(path, contents, "utf8");
  chmodSync(path, 0o755);
}

function buildZshWrapper(
  fileName: ".zshenv" | ".zprofile" | ".zshrc",
  options: {
    restoreOriginalZdotdir?: boolean;
    sourceIntegrationScript?: boolean;
  } = {}
): string {
  const lines = [
    'if [[ -n "${KMUX_ORIGINAL_ZDOTDIR:-}" ]]; then',
    '  _kmux_wrapper_zdotdir="$ZDOTDIR"',
    '  export ZDOTDIR="$KMUX_ORIGINAL_ZDOTDIR"',
    `  if [[ -f "$ZDOTDIR/${fileName}" ]]; then`,
    `    source "$ZDOTDIR/${fileName}"`,
    "  fi"
  ];

  if (!options.restoreOriginalZdotdir) {
    lines.push(
      '  if [[ -n "${ZDOTDIR:-}" && "$ZDOTDIR" != "$_kmux_wrapper_zdotdir" ]]; then'
    );
    lines.push('    export KMUX_ORIGINAL_ZDOTDIR="$ZDOTDIR"');
    lines.push("  fi");
    lines.push('  if [[ -n "${HISTFILE:-}" ]]; then');
    lines.push('    export KMUX_ORIGINAL_HISTFILE="$HISTFILE"');
    lines.push("  fi");
  }

  if (options.restoreOriginalZdotdir) {
    lines.push('  _kmux_restored_zdotdir="${ZDOTDIR:-$KMUX_ORIGINAL_ZDOTDIR}"');
    lines.push(
      '  if [[ "${HISTFILE:-}" == "$_kmux_wrapper_zdotdir/.zsh_history" ]]; then'
    );
    lines.push(
      '    export HISTFILE="${KMUX_ORIGINAL_HISTFILE:-${_kmux_restored_zdotdir:-$KMUX_ORIGINAL_ZDOTDIR}/.zsh_history}"'
    );
    lines.push("  fi");
  }

  if (options.sourceIntegrationScript) {
    lines.push('  if [[ -f "${KMUX_ZSH_INTEGRATION_SCRIPT:-}" ]]; then');
    lines.push('    source "$KMUX_ZSH_INTEGRATION_SCRIPT"');
    lines.push("  fi");
  }

  if (options.restoreOriginalZdotdir) {
    lines.push(
      '  export ZDOTDIR="${_kmux_restored_zdotdir:-$KMUX_ORIGINAL_ZDOTDIR}"'
    );
    lines.push("  unset _kmux_restored_zdotdir");
  } else {
    lines.push('  export ZDOTDIR="$_kmux_wrapper_zdotdir"');
  }

  lines.push("  unset _kmux_wrapper_zdotdir");
  lines.push("fi");
  lines.push("");

  return lines.join("\n");
}

function buildZshIntegrationScript(): string {
  return [
    '[[ "${KMUX_SHELL_INTEGRATION:-}" == "1" ]] || return 0',
    "[[ -o interactive ]] || return 0",
    '[[ -z "${__KMUX_OSC7_INSTALLED:-}" ]] || return 0',
    "typeset -g __KMUX_OSC7_INSTALLED=1",
    "typeset -g __KMUX_SHELL_READY_EMITTED=0",
    "",
    "function _kmux_prepend_agent_bin() {",
    "  emulate -L zsh",
    '  local agent_bin="${KMUX_AGENT_WRAPPER_BIN_DIR:-${KMUX_AGENT_BIN_DIR:-}}"',
    '  [[ -n "$agent_bin" && -d "$agent_bin" ]] || return 0',
    "  local -a next_path",
    "  local path_entry",
    '  next_path=("$agent_bin")',
    '  for path_entry in "${path[@]}"; do',
    '    [[ "$path_entry" == "$agent_bin" ]] || next_path+=("$path_entry")',
    "  done",
    '  path=("${next_path[@]}")',
    "  export PATH",
    "  rehash",
    "}",
    "",
    "function _kmux_percent_encode() {",
    "  emulate -L zsh",
    "  local LC_ALL=C",
    '  local input="${1-}"',
    '  local output=""',
    "  local index char encoded",
    "  for (( index = 1; index <= ${#input}; index += 1 )); do",
    '    char="${input[index]}"',
    '    case "$char" in',
    "      [a-zA-Z0-9.~/_-])",
    '        output+="$char"',
    "        ;;",
    "      *)",
    "        printf -v encoded '%%%02X' \"'$char\"",
    '        output+="$encoded"',
    "        ;;",
    "    esac",
    "  done",
    '  print -nr -- "$output"',
    "}",
    "",
    "function _kmux_emit_osc7() {",
    "  emulate -L zsh",
    '  local pwd_path="${PWD:-}"',
    '  [[ -n "$pwd_path" ]] || return 0',
    "  local host_part path_part",
    '  host_part="$(_kmux_percent_encode "${HOST:-localhost}")"',
    '  path_part="$(_kmux_percent_encode "$pwd_path")"',
    "  printf '\\e]7;%s\\a' \"file://${host_part}${path_part}\"",
    "}",
    "",
    "function _kmux_emit_shell_ready() {",
    "  emulate -L zsh",
    '  [[ "${__KMUX_SHELL_READY_EMITTED:-0}" == "0" ]] || return 0',
    "  typeset -g __KMUX_SHELL_READY_EMITTED=1",
    `  printf '\\e]${SHELL_READY_OSC};${SHELL_READY_OSC_PAYLOAD}\\a'`,
    "}",
    "",
    "_kmux_prepend_agent_bin",
    "unfunction _kmux_prepend_agent_bin",
    "",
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
    "}",
    ""
  ].join("\n");
}

function buildBashProfileWrapper(): string {
  return [
    'if [[ -n "${KMUX_ORIGINAL_HOME:-}" ]]; then',
    '  export HOME="$KMUX_ORIGINAL_HOME"',
    '  if [[ -f "$HOME/.bash_profile" ]]; then',
    '    source "$HOME/.bash_profile"',
    '  elif [[ -f "$HOME/.bash_login" ]]; then',
    '    source "$HOME/.bash_login"',
    '  elif [[ -f "$HOME/.profile" ]]; then',
    '    source "$HOME/.profile"',
    "  fi",
    '  if [[ -f "${KMUX_BASH_INTEGRATION_SCRIPT:-}" ]]; then',
    '    source "$KMUX_BASH_INTEGRATION_SCRIPT"',
    "  fi",
    "fi",
    ""
  ].join("\n");
}

function buildBashRcWrapper(): string {
  return [
    'if [[ -n "${KMUX_ORIGINAL_HOME:-}" ]]; then',
    '  export HOME="$KMUX_ORIGINAL_HOME"',
    '  if [[ -f "$HOME/.bashrc" ]]; then',
    '    source "$HOME/.bashrc"',
    "  fi",
    '  if [[ -f "${KMUX_BASH_INTEGRATION_SCRIPT:-}" ]]; then',
    '    source "$KMUX_BASH_INTEGRATION_SCRIPT"',
    "  fi",
    "fi",
    ""
  ].join("\n");
}

function buildBashIntegrationScript(): string {
  return [
    '[[ "${KMUX_SHELL_INTEGRATION:-}" == "1" ]] || return 0',
    '[[ "$-" == *i* ]] || return 0',
    '[[ -z "${__KMUX_OSC7_INSTALLED:-}" ]] || return 0',
    "__KMUX_OSC7_INSTALLED=1",
    "__KMUX_SHELL_READY_EMITTED=0",
    "",
    "_kmux_prepend_agent_bin() {",
    '  local agent_bin="${KMUX_AGENT_WRAPPER_BIN_DIR:-${KMUX_AGENT_BIN_DIR:-}}"',
    '  [[ -n "$agent_bin" && -d "$agent_bin" ]] || return 0',
    "  local -a next_path",
    "  local path_value path_entry path_entry_is_last",
    '  path_value="${PATH-}"',
    '  next_path=("$agent_bin")',
    "  while :; do",
    "    path_entry_is_last=0",
    '    if [[ "$path_value" == *:* ]]; then',
    '      path_entry="${path_value%%:*}"',
    '      path_value="${path_value#*:}"',
    "    else",
    '      path_entry="$path_value"',
    "      path_entry_is_last=1",
    "    fi",
    '    [[ "$path_entry" == "$agent_bin" ]] || next_path+=("$path_entry")',
    '    [[ "$path_entry_is_last" == "1" ]] && break',
    "  done",
    '  PATH="$(IFS=:; printf "%s" "${next_path[*]}")"',
    "  export PATH",
    "  hash -r",
    "}",
    "",
    "_kmux_percent_encode() {",
    "  local LC_ALL=C",
    '  local input="${1-}"',
    '  local output=""',
    "  local index char encoded",
    "  for ((index = 0; index < ${#input}; index += 1)); do",
    '    char="${input:index:1}"',
    '    case "$char" in',
    "      [a-zA-Z0-9.~/_-])",
    '        output+="$char"',
    "        ;;",
    "      *)",
    "        printf -v encoded '%%%02X' \"'$char\"",
    '        output+="$encoded"',
    "        ;;",
    "    esac",
    "  done",
    '  printf "%s" "$output"',
    "}",
    "",
    "_kmux_emit_osc7() {",
    '  local pwd_path="${PWD:-}"',
    '  [[ -n "$pwd_path" ]] || return 0',
    "  local host_part path_part",
    '  host_part="$(_kmux_percent_encode "${HOSTNAME:-localhost}")"',
    '  path_part="$(_kmux_percent_encode "$pwd_path")"',
    '  printf \'\\033]7;file://%s%s\\a\' "$host_part" "$path_part"',
    "}",
    "",
    "_kmux_emit_shell_ready() {",
    '  [[ "${__KMUX_SHELL_READY_EMITTED:-0}" == "0" ]] || return 0',
    "  __KMUX_SHELL_READY_EMITTED=1",
    `  printf '\\033]${SHELL_READY_OSC};${SHELL_READY_OSC_PAYLOAD}\\a'`,
    "}",
    "",
    '_kmux_prompt_decl="$(declare -p PROMPT_COMMAND 2>/dev/null || true)"',
    'case "$_kmux_prompt_decl" in',
    '  "declare -a PROMPT_COMMAND="*)',
    "    _kmux_prompt_found=0",
    '    for _kmux_prompt_command in "${PROMPT_COMMAND[@]}"; do',
    '      if [[ "$_kmux_prompt_command" == "_kmux_emit_osc7" ]]; then',
    "        _kmux_prompt_found=1",
    "        break",
    "      fi",
    "    done",
    '    if [[ "$_kmux_prompt_found" -eq 0 ]]; then',
    "      PROMPT_COMMAND+=(_kmux_emit_osc7)",
    "    fi",
    "    unset _kmux_prompt_command _kmux_prompt_found",
    "    ;;",
    "  *)",
    '    case ";${PROMPT_COMMAND:-};" in',
    '      *";_kmux_emit_osc7;"*) ;;',
    '      *) PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND; }_kmux_emit_osc7" ;;',
    "    esac",
    "    ;;",
    "esac",
    "unset _kmux_prompt_decl",
    "",
    '_kmux_prompt_decl="$(declare -p PROMPT_COMMAND 2>/dev/null || true)"',
    'case "$_kmux_prompt_decl" in',
    '  "declare -a PROMPT_COMMAND="*)',
    "    _kmux_prompt_found=0",
    '    for _kmux_prompt_command in "${PROMPT_COMMAND[@]}"; do',
    '      if [[ "$_kmux_prompt_command" == "_kmux_emit_shell_ready" ]]; then',
    "        _kmux_prompt_found=1",
    "        break",
    "      fi",
    "    done",
    '    if [[ "$_kmux_prompt_found" -eq 0 ]]; then',
    "      PROMPT_COMMAND+=(_kmux_emit_shell_ready)",
    "    fi",
    "    unset _kmux_prompt_command _kmux_prompt_found",
    "    ;;",
    "  *)",
    '    case ";${PROMPT_COMMAND:-};" in',
    '      *";_kmux_emit_shell_ready;"*) ;;',
    '      *) PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND; }_kmux_emit_shell_ready" ;;',
    "    esac",
    "    ;;",
    "esac",
    "unset _kmux_prompt_decl",
    "",
    "_kmux_prepend_agent_bin",
    "unset -f _kmux_prepend_agent_bin",
    "",
    "_kmux_emit_osc7",
    ""
  ].join("\n");
}

function buildFishWrapper(): string {
  return [
    "if set -q KMUX_ORIGINAL_XDG_CONFIG_HOME",
    '  set -gx XDG_CONFIG_HOME "$KMUX_ORIGINAL_XDG_CONFIG_HOME"',
    '  for _kmux_config in "$XDG_CONFIG_HOME"/fish/conf.d/*.fish',
    '    if test -f "$_kmux_config"',
    '      source "$_kmux_config"',
    "    end",
    "  end",
    "  set -e _kmux_config",
    '  if test -f "$XDG_CONFIG_HOME/fish/config.fish"',
    '    source "$XDG_CONFIG_HOME/fish/config.fish"',
    "  end",
    '  if test -f "$KMUX_FISH_INTEGRATION_SCRIPT"',
    '    source "$KMUX_FISH_INTEGRATION_SCRIPT"',
    "  end",
    "end",
    ""
  ].join("\n");
}

function buildFishIntegrationScript(): string {
  return [
    'test "$KMUX_SHELL_INTEGRATION" = "1"; or return 0',
    "status is-interactive; or return 0",
    "set -q __KMUX_OSC7_INSTALLED; and return 0",
    "set -g __KMUX_OSC7_INSTALLED 1",
    "set -g __KMUX_SHELL_READY_EMITTED 0",
    "",
    'set -l _kmux_agent_wrapper_bin "$KMUX_AGENT_WRAPPER_BIN_DIR"',
    'test -n "$_kmux_agent_wrapper_bin"; or set _kmux_agent_wrapper_bin "$KMUX_AGENT_BIN_DIR"',
    'if test -n "$_kmux_agent_wrapper_bin"; and test -d "$_kmux_agent_wrapper_bin"',
    '  set -l _kmux_next_path "$_kmux_agent_wrapper_bin"',
    "  for _kmux_path_entry in $PATH",
    '    test "$_kmux_path_entry" = "$_kmux_agent_wrapper_bin"; or set -a _kmux_next_path "$_kmux_path_entry"',
    "  end",
    "  set -gx PATH $_kmux_next_path",
    "  set -e _kmux_next_path",
    "  set -e _kmux_path_entry",
    "end",
    "set -e _kmux_agent_wrapper_bin",
    "",
    "function __kmux_percent_encode",
    '  string escape --style=url -- $argv[1] | string replace -a "%2F" "/"',
    "end",
    "",
    "set -g __KMUX_OSC7_HOST (__kmux_percent_encode (hostname))",
    "",
    "function __kmux_emit_osc7 --on-event fish_prompt",
    '  set -l pwd_path "$PWD"',
    '  test -n "$pwd_path"; or return 0',
    '  set -l path_part (__kmux_percent_encode "$pwd_path")',
    '  printf \'\\033]7;file://%s%s\\a\' "$__KMUX_OSC7_HOST" "$path_part"',
    "end",
    "",
    "function __kmux_emit_shell_ready --on-event fish_prompt",
    '  test "$__KMUX_SHELL_READY_EMITTED" = "0"; or return 0',
    "  set -g __KMUX_SHELL_READY_EMITTED 1",
    `  printf '\\033]${SHELL_READY_OSC};${SHELL_READY_OSC_PAYLOAD}\\a'`,
    "end",
    "",
    "__kmux_emit_osc7",
    ""
  ].join("\n");
}

function buildPathFilteringHelperLines(): string[] {
  return [
    "kmux_filter_path() {",
    '  _kmux_input_path="${1-}"',
    '  _kmux_result=""',
    "  _kmux_result_set=0",
    "  while :; do",
    '    case "$_kmux_input_path" in',
    "      *:*)",
    '        _kmux_segment="${_kmux_input_path%%:*}"',
    '        _kmux_input_path="${_kmux_input_path#*:}"',
    "        ;;",
    "      *)",
    '        _kmux_segment="$_kmux_input_path"',
    '        _kmux_input_path=""',
    "        ;;",
    "    esac",
    '    _kmux_skip_segment="0"',
    '    for _kmux_filter_dir in "${KMUX_AGENT_BIN_DIR:-}" "${KMUX_AGENT_WRAPPER_BIN_DIR:-}"; do',
    '      if [ -n "$_kmux_filter_dir" ] && [ "$_kmux_segment" = "$_kmux_filter_dir" ]; then',
    '        _kmux_skip_segment="1"',
    "      fi",
    "    done",
    '    if [ "$_kmux_skip_segment" != "1" ]; then',
    '      if [ "$_kmux_result_set" -eq 0 ]; then',
    '        _kmux_result="$_kmux_segment"',
    "        _kmux_result_set=1",
    "      else",
    '        _kmux_result="${_kmux_result}:$_kmux_segment"',
    "      fi",
    "    fi",
    '    [ -n "$_kmux_input_path" ] || break',
    "  done",
    "  unset _kmux_filter_dir _kmux_skip_segment",
    '  printf "%s" "$_kmux_result"',
    "}",
    ""
  ];
}

function buildNodeRuntimeResolverLines(): string[] {
  return [
    "kmux_resolve_node_runtime() {",
    '  if [ -n "${KMUX_NODE_PATH:-}" ] && [ -x "${KMUX_NODE_PATH}" ]; then',
    '    printf "%s" "$KMUX_NODE_PATH"',
    "    return 0",
    "  fi",
    "  if command -v node >/dev/null 2>&1; then",
    "    command -v node",
    "    return 0",
    "  fi",
    "  return 1",
    "}",
    ""
  ];
}

function buildAgentHookRunnerScript(): string {
  return `
const net = require("node:net");
const path = require("node:path");

const outputJson = process.env.KMUX_AGENT_HOOK_OUTPUT_MODE === "json";
const diagnose = process.argv.includes("--diagnose");
const ensureIntegration = process.argv[2] === "--ensure-integration";
const hookResponses = ${JSON.stringify(GENERATED_AGENT_HOOK_RESPONSES)};

function resolveTransport() {
  const explicit = (process.env.KMUX_AGENT_HOOK_TRANSPORT || "").trim();
  const socketPath = (process.env.KMUX_SOCKET_PATH || "").trim();
  const endpoint = (process.env.KMUX_AGENT_HOOK_ENDPOINT || "").trim();
  const token = (process.env.KMUX_AUTH_TOKEN || "").trim();
  const localPresent = Boolean(socketPath);
  const remotePresent = Boolean(endpoint || token);
  const localComplete = path.isAbsolute(socketPath);
  const remoteComplete = path.isAbsolute(endpoint) && Boolean(token);
  if (explicit && explicit !== "local" && explicit !== "remote") {
    return { status: "blocked", reason: "transport-invalid" };
  }
  if (explicit === "local") {
    return localComplete
      ? { status: "ready", transport: "local", socketPath }
      : { status: "blocked", transport: "local", reason: "local-tuple-incomplete" };
  }
  if (explicit === "remote") {
    return remoteComplete
      ? { status: "blocked", transport: "remote", reason: "remote-transport-unavailable" }
      : { status: "blocked", transport: "remote", reason: "remote-tuple-incomplete" };
  }
  if (localComplete && !remotePresent) {
    return { status: "ready", transport: "local", socketPath, inferred: true };
  }
  if (remoteComplete && !localPresent) {
    return { status: "blocked", transport: "remote", reason: "remote-transport-unavailable", inferred: true };
  }
  if (!localPresent && !remotePresent) {
    return { status: "blocked", reason: "transport-missing" };
  }
  return {
    status: "blocked",
    reason: localComplete && remoteComplete ? "transport-ambiguous" : "transport-tuple-incomplete",
  };
}

const transport = resolveTransport();

function hookResponsePayload(outcome) {
  const agent = (process.env.KMUX_HOOK_AGENT || "").trim().toLowerCase();
  const eventName = (process.env.KMUX_HOOK_EVENT || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  const policy = Object.prototype.hasOwnProperty.call(hookResponses, agent)
    ? hookResponses[agent]
    : undefined;
  if (!policy) return {};
  const eventPolicy = Object.entries(policy.fallbackByEvent || {}).find(
    ([event]) => event.toLowerCase().replace(/[^a-z0-9]/g, "") === eventName
  );
  if (eventPolicy) return eventPolicy[1];
  return outcome === "success" ? policy.success || {} : policy.fallback || {};
}

function emitResponse(outcome) {
  if (outputJson) {
    process.stdout.write(JSON.stringify(hookResponsePayload(outcome)) + "\\n");
  }
}

function finish(outcome = "fallback") {
  emitResponse(outcome);
  process.exit(0);
}

if (diagnose) {
  process.stdout.write(JSON.stringify(transport) + "\\n");
  process.exit(transport.status === "ready" ? 0 : 1);
}

function connectAndEnsureIntegration() {
  const socketPath = transport.status === "ready" && transport.transport === "local"
    ? transport.socketPath
    : undefined;
  const vendor = process.argv[3];
  const configPath = process.argv[4];
  if (
    !socketPath ||
    !Object.hasOwn(hookResponses, vendor) ||
    !path.isAbsolute(configPath || "")
  ) {
    process.exit(1);
  }

  const socket = net.createConnection(socketPath);
  let settled = false;
  let buffer = "";
  const complete = (exitCode, result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    socket.destroy();
    if (outputJson && result !== undefined) {
      process.stdout.write(JSON.stringify(result) + "\\n");
    }
    process.exit(exitCode);
  };
  const timeout = setTimeout(() => complete(1), ${AGENT_HOOK_RPC_TIMEOUT_MS});

  socket.on("connect", () => {
    socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "agent_integration_" + Date.now().toString(36),
        method: "agent.integration.ensure",
        params: {
          vendor,
          path: configPath,
          authToken: process.env.KMUX_AUTH_TOKEN || undefined,
        },
      }) + "\\n"
    );
  });
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const newline = buffer.indexOf("\\n");
    if (newline < 0) return;
    try {
      const response = JSON.parse(buffer.slice(0, newline));
      const result = response && response.result;
      complete(
        result && (result.status === "changed" || result.status === "current")
          ? 0
          : 1,
        result || response.error
      );
    } catch {
      complete(1);
    }
  });
  socket.on("error", () => complete(1));
  socket.on("close", () => complete(1));
}

function buildParams(payload) {
  return {
    agent: process.env.KMUX_HOOK_AGENT,
    hookEvent: process.env.KMUX_HOOK_EVENT,
    payload,
    workspaceId: process.env.KMUX_WORKSPACE_ID || undefined,
    surfaceId: process.env.KMUX_SURFACE_ID || undefined,
    sessionId: process.env.KMUX_SESSION_ID || undefined,
    authToken: process.env.KMUX_AUTH_TOKEN || undefined,
  };
}

function connectAndSend(payload) {
  const socketPath = transport.status === "ready" && transport.transport === "local"
    ? transport.socketPath
    : undefined;
  const agent = process.env.KMUX_HOOK_AGENT;
  const hookEvent = process.env.KMUX_HOOK_EVENT;
  if (!socketPath || !agent || !hookEvent) {
    finish();
    return;
  }

  const socket = net.createConnection(socketPath);
  let settled = false;
  let buffer = "";

  const timeout = setTimeout(() => {
    complete();
  }, ${AGENT_HOOK_RPC_TIMEOUT_MS});

  function complete(outcome = "fallback") {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timeout);
    socket.destroy();
    finish(outcome);
  }

  socket.on("connect", () => {
    socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "hook_" + Date.now().toString(36),
        method: "agent.hook",
        params: buildParams(payload),
      }) + "\\n"
    );
  });

  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    if (buffer.includes("\\n")) {
      try {
        const response = JSON.parse(buffer.slice(0, buffer.indexOf("\\n")));
        complete(response && !response.error ? "success" : "fallback");
      } catch {
        complete("fallback");
      }
    }
  });

  socket.on("error", () => {
    complete();
  });

  socket.on("close", () => {
    complete();
  });
}

function forwardFromStdin() {
  if (process.stdin.isTTY) {
    connectAndSend({});
    return;
  }

  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
  });
  process.stdin.on("error", () => {
    finish();
  });
  process.stdin.on("end", () => {
    const trimmed = input.trim();
    if (!trimmed) {
      connectAndSend({});
      return;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        connectAndSend(parsed);
        return;
      }
    } catch {}
    connectAndSend({});
  });
  process.stdin.resume();
}

if (ensureIntegration) {
  connectAndEnsureIntegration();
} else {
  forwardFromStdin();
}
`.trim();
}

function buildAgentHookHelperScript(): string {
  return [
    "#!/bin/sh",
    'KMUX_AGENT_HOOK_OUTPUT_MODE="${KMUX_AGENT_HOOK_OUTPUT_MODE:-silent}"',
    "kmux_print_hook_fallback() {",
    '  if [ "$KMUX_AGENT_HOOK_OUTPUT_MODE" != "json" ]; then',
    "    return 0",
    "  fi",
    '  _kmux_hook_agent="$(printf "%s" "${1:-}" | tr "[:upper:]" "[:lower:]")"',
    '  _kmux_hook_event="$(printf "%s" "${2:-}" | tr "[:upper:]" "[:lower:]" | tr -cd "[:alnum:]")"',
    ...buildGeneratedHookFallbackCaseLines(),
    '  printf "{}\\n"',
    "}",
    'if [ "$#" -lt 2 ]; then',
    "  kmux_print_hook_fallback",
    "  exit 0",
    "fi",
    "",
    'KMUX_AGENT_BIN_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    ...buildPathFilteringHelperLines(),
    ...buildNodeRuntimeResolverLines(),
    'PATH="$(kmux_filter_path "${PATH:-}")"',
    "export PATH",
    "kmux_dispatch_hook() {",
    '  KMUX_NODE_RUNTIME="$(kmux_resolve_node_runtime 2>/dev/null || true)"',
    '  [ -n "$KMUX_NODE_RUNTIME" ] || return 1',
    '  KMUX_AGENT_HELPER_PATH="${KMUX_AGENT_BIN_DIR}/kmux-agent-hook.cjs"',
    '  [ -f "$KMUX_AGENT_HELPER_PATH" ] || return 1',
    '  if [ "$KMUX_AGENT_HOOK_OUTPUT_MODE" = "json" ]; then',
    '    env KMUX_HOOK_AGENT="$1" KMUX_HOOK_EVENT="$2" ELECTRON_RUN_AS_NODE=1 "$KMUX_NODE_RUNTIME" "$KMUX_AGENT_HELPER_PATH" "$@" 2>/dev/null',
    "    return $?",
    "  fi",
    '  env KMUX_HOOK_AGENT="$1" KMUX_HOOK_EVENT="$2" ELECTRON_RUN_AS_NODE=1 "$KMUX_NODE_RUNTIME" "$KMUX_AGENT_HELPER_PATH" "$@" >/dev/null 2>&1',
    "  return $?",
    "}",
    "",
    'if [ "${1:-}" = "--diagnose" ]; then',
    '  KMUX_AGENT_HOOK_OUTPUT_MODE="json"',
    "  export KMUX_AGENT_HOOK_OUTPUT_MODE",
    '  kmux_dispatch_hook "$@"',
    "  exit $?",
    "fi",
    "",
    'if [ "${1:-}" = "--ensure-integration" ]; then',
    '  kmux_dispatch_hook "$@"',
    "  exit $?",
    "fi",
    "",
    'if kmux_dispatch_hook "$@"; then',
    "  exit 0",
    "fi",
    "",
    'kmux_print_hook_fallback "$@"',
    "",
    "exit 0",
    ""
  ].join("\n");
}

function buildGeneratedHookFallbackCaseLines(): string[] {
  const lines = ['  case "$_kmux_hook_agent:$_kmux_hook_event" in'];
  for (const [agentId, policy] of Object.entries(
    GENERATED_AGENT_HOOK_RESPONSES
  )) {
    for (const [event, response] of Object.entries(policy.fallbackByEvent)) {
      const normalizedEvent = event.toLowerCase().replace(/[^a-z0-9]/gu, "");
      lines.push(
        `    ${agentId}:${normalizedEvent}) printf '%s\\n' ${quotePosixWord(
          JSON.stringify(response)
        )}; return 0 ;;`
      );
    }
    lines.push(
      `    ${agentId}:*) printf '%s\\n' ${quotePosixWord(
        JSON.stringify(policy.fallback)
      )}; return 0 ;;`
    );
  }
  lines.push("  esac");
  return lines;
}

function quotePosixWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function buildVersionGatedAgentWrapperScript(
  wrapperPolicy: ResolvedAgentCommandWrapperDefinition
): string {
  const defaultHome = wrapperPolicy.defaultHomeRelativePath.replace(/^\/+/, "");
  return [
    "#!/bin/sh",
    "set -u",
    "",
    'KMUX_AGENT_WRAPPER_BIN_DIR="${KMUX_AGENT_WRAPPER_BIN_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}"',
    'KMUX_AGENT_BIN_DIR="${KMUX_AGENT_BIN_DIR:-$KMUX_AGENT_WRAPPER_BIN_DIR}"',
    ...buildPathFilteringHelperLines(),
    ...buildNodeRuntimeResolverLines(),
    'PATH="$(kmux_filter_path "${PATH:-}")"',
    "export PATH",
    "",
    `KMUX_REAL_AGENT="$(command -v ${wrapperPolicy.executable} 2>/dev/null || true)"`,
    'if [ -z "$KMUX_REAL_AGENT" ] || [ "$KMUX_REAL_AGENT" = "$0" ]; then',
    "  exit 127",
    "fi",
    "",
    'KMUX_NODE_RUNTIME="$(kmux_resolve_node_runtime 2>/dev/null || true)"',
    `KMUX_AGENT_HOME="\${${wrapperPolicy.homeEnvironmentVariable}:-\${HOME}/${defaultHome}}"`,
    'if [ -x "${KMUX_AGENT_BIN_DIR}/kmux-agent-hook" ]; then',
    `  "\${KMUX_AGENT_BIN_DIR}/kmux-agent-hook" --ensure-integration ${quotePosixWord(wrapperPolicy.agentId)} "\${KMUX_AGENT_HOME}/${wrapperPolicy.integrationRelativePath}" >/dev/null 2>&1 || true`,
    "fi",
    "",
    "kmux_log_agent_wrapper() {",
    '  [ -n "${KMUX_DEBUG_LOG_PATH:-}" ] || return 0',
    '  [ -n "${KMUX_NODE_RUNTIME:-}" ] || return 0',
    '  KMUX_WRAPPER_STDIN_TTY="0"',
    '  KMUX_WRAPPER_STDOUT_TTY="0"',
    '  KMUX_WRAPPER_STDERR_TTY="0"',
    '  [ -t 0 ] && KMUX_WRAPPER_STDIN_TTY="1"',
    '  [ -t 1 ] && KMUX_WRAPPER_STDOUT_TTY="1"',
    '  [ -t 2 ] && KMUX_WRAPPER_STDERR_TTY="1"',
    '  KMUX_WRAPPER_TTY_PATH="$(tty 2>/dev/null || true)"',
    `  env KMUX_DEBUG_LOG_SCOPE=${quotePosixWord(`${wrapperPolicy.agentId}.wrapper.invoke`)} \\`,
    '    KMUX_DEBUG_LOG_PATH="${KMUX_DEBUG_LOG_PATH}" \\',
    '    KMUX_DEBUG_LOG_PID="$$" \\',
    '    KMUX_REAL_AGENT="${KMUX_REAL_AGENT:-}" \\',
    '    KMUX_NODE_RUNTIME="${KMUX_NODE_RUNTIME:-}" \\',
    '    KMUX_AGENT_HOME="${KMUX_AGENT_HOME:-}" \\',
    '    KMUX_USE_AGENT_HOOKS="${KMUX_USE_AGENT_HOOKS:-0}" \\',
    '    KMUX_AGENT_BIN_DIR="${KMUX_AGENT_BIN_DIR:-}" \\',
    '    KMUX_SHELL_INTEGRATION="${KMUX_SHELL_INTEGRATION:-}" \\',
    '    KMUX_ORIGINAL_HOME="${KMUX_ORIGINAL_HOME:-}" \\',
    '    KMUX_ORIGINAL_ZDOTDIR="${KMUX_ORIGINAL_ZDOTDIR:-}" \\',
    '    KMUX_ORIGINAL_XDG_CONFIG_HOME="${KMUX_ORIGINAL_XDG_CONFIG_HOME:-}" \\',
    '    PATH="${PATH:-}" \\',
    '    HOME="${HOME:-}" \\',
    '    SHELL="${SHELL:-}" \\',
    '    TERM="${TERM:-}" \\',
    '    TERM_PROGRAM="${TERM_PROGRAM:-}" \\',
    '    TERM_SESSION_ID="${TERM_SESSION_ID:-}" \\',
    '    LC_TERMINAL="${LC_TERMINAL:-}" \\',
    '    LC_TERMINAL_VERSION="${LC_TERMINAL_VERSION:-}" \\',
    '    ITERM_SESSION_ID="${ITERM_SESSION_ID:-}" \\',
    '    COLORTERM="${COLORTERM:-}" \\',
    '    TMUX="${TMUX:-}" \\',
    '    TMUX_PANE="${TMUX_PANE:-}" \\',
    '    STY="${STY:-}" \\',
    '    SSH_TTY="${SSH_TTY:-}" \\',
    '    INSIDE_EMACS="${INSIDE_EMACS:-}" \\',
    '    PWD="${PWD:-}" \\',
    '    ZDOTDIR="${ZDOTDIR:-}" \\',
    '    XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-}" \\',
    '    KMUX_WORKSPACE_ID="${KMUX_WORKSPACE_ID:-}" \\',
    '    KMUX_SURFACE_ID="${KMUX_SURFACE_ID:-}" \\',
    '    KMUX_SESSION_ID="${KMUX_SESSION_ID:-}" \\',
    '    KMUX_WRAPPER_STDIN_TTY="${KMUX_WRAPPER_STDIN_TTY}" \\',
    '    KMUX_WRAPPER_STDOUT_TTY="${KMUX_WRAPPER_STDOUT_TTY}" \\',
    '    KMUX_WRAPPER_STDERR_TTY="${KMUX_WRAPPER_STDERR_TTY}" \\',
    '    KMUX_WRAPPER_TTY_PATH="${KMUX_WRAPPER_TTY_PATH:-}" \\',
    "    ELECTRON_RUN_AS_NODE=1 \"$KMUX_NODE_RUNTIME\" <<'EOF' >/dev/null 2>&1 || true",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "",
    "const logPath = (process.env.KMUX_DEBUG_LOG_PATH || '').trim();",
    "if (!logPath || !path.isAbsolute(logPath)) {",
    "  process.exit(0);",
    "}",
    "",
    "const record = {",
    "  scope: process.env.KMUX_DEBUG_LOG_SCOPE || 'agent.wrapper.invoke',",
    "  shellPid: process.env.KMUX_DEBUG_LOG_PID || '',",
    "  realAgent: process.env.KMUX_REAL_AGENT || '',",
    "  nodeRuntime: process.env.KMUX_NODE_RUNTIME || '',",
    "  agentHome: process.env.KMUX_AGENT_HOME || '',",
    "  useAgentHooks: process.env.KMUX_USE_AGENT_HOOKS || '0',",
    "  agentBinDir: process.env.KMUX_AGENT_BIN_DIR || '',",
    "  shellIntegration: process.env.KMUX_SHELL_INTEGRATION || '',",
    "  originalHome: process.env.KMUX_ORIGINAL_HOME || '',",
    "  originalZdotdir: process.env.KMUX_ORIGINAL_ZDOTDIR || '',",
    "  originalXdgConfigHome: process.env.KMUX_ORIGINAL_XDG_CONFIG_HOME || '',",
    "  path: process.env.PATH || '',",
    "  home: process.env.HOME || '',",
    "  shell: process.env.SHELL || '',",
    "  term: process.env.TERM || '',",
    "  termProgram: process.env.TERM_PROGRAM || '',",
    "  termSessionId: process.env.TERM_SESSION_ID || '',",
    "  lcTerminal: process.env.LC_TERMINAL || '',",
    "  lcTerminalVersion: process.env.LC_TERMINAL_VERSION || '',",
    "  itermSessionId: process.env.ITERM_SESSION_ID || '',",
    "  colorTerm: process.env.COLORTERM || '',",
    "  tmux: process.env.TMUX || '',",
    "  tmuxPane: process.env.TMUX_PANE || '',",
    "  sty: process.env.STY || '',",
    "  sshTty: process.env.SSH_TTY || '',",
    "  insideEmacs: process.env.INSIDE_EMACS || '',",
    "  pwd: process.env.PWD || '',",
    "  zdotdir: process.env.ZDOTDIR || '',",
    "  xdgConfigHome: process.env.XDG_CONFIG_HOME || '',",
    "  workspaceId: process.env.KMUX_WORKSPACE_ID || '',",
    "  surfaceId: process.env.KMUX_SURFACE_ID || '',",
    "  sessionId: process.env.KMUX_SESSION_ID || '',",
    "  wrapperStdinTTY: process.env.KMUX_WRAPPER_STDIN_TTY === '1',",
    "  wrapperStdoutTTY: process.env.KMUX_WRAPPER_STDOUT_TTY === '1',",
    "  wrapperStderrTTY: process.env.KMUX_WRAPPER_STDERR_TTY === '1',",
    "  wrapperTTYPath: process.env.KMUX_WRAPPER_TTY_PATH || '',",
    "  loggerStdoutIsTTY: Boolean(process.stdout.isTTY),",
    "  loggerStdinIsTTY: Boolean(process.stdin.isTTY),",
    "};",
    "",
    "const serializeRecord = (value) =>",
    "  `${new Date().toISOString()} pid=${process.env.KMUX_DEBUG_LOG_PID || process.pid} ${JSON.stringify(value)}\\n`;",
    "const formattedRecord = serializeRecord(record);",
    `const maxLogBytes = ${MAX_DIAGNOSTICS_LOG_BYTES};`,
    "const originalRecordBytes = Buffer.byteLength(formattedRecord);",
    "const logRecord = originalRecordBytes <= maxLogBytes",
    "  ? formattedRecord",
    "  : serializeRecord({",
    "      scope: record.scope,",
    "      diagnosticRecordTruncated: true,",
    "      originalRecordBytes,",
    "    });",
    "",
    "fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });",
    "const logFile = fs.openSync(logPath, 'a', 0o600);",
    "try {",
    "  fs.fchmodSync(logFile, 0o600);",
    "  if (",
    "    fs.fstatSync(logFile).size + Buffer.byteLength(logRecord) >",
    "    maxLogBytes",
    "  ) {",
    "    fs.ftruncateSync(logFile, 0);",
    "  }",
    "  fs.writeSync(logFile, logRecord, null, 'utf8');",
    "} finally {",
    "  fs.closeSync(logFile);",
    "}",
    "EOF",
    "}",
    "",
    'KMUX_USE_AGENT_HOOKS="0"',
    `if [ -f "$KMUX_AGENT_HOME/${wrapperPolicy.integrationRelativePath}" ] &&`,
    `  grep -q ${quotePosixWord(wrapperPolicy.integrationManagedMarker)} "$KMUX_AGENT_HOME/${wrapperPolicy.integrationRelativePath}" 2>/dev/null &&`,
    `  grep -q ${quotePosixWord(wrapperPolicy.integrationContractMarker)} "$KMUX_AGENT_HOME/${wrapperPolicy.integrationRelativePath}" 2>/dev/null; then`,
    '  KMUX_USE_AGENT_HOOKS="1"',
    "fi",
    "# The wrapper's reviewed notification policy is appended only when the user",
    "# did not supply an explicit -c/--config override.",
    "kmux_has_notification_method_override() {",
    '  _kmux_expect_config_value="0"',
    '  for _kmux_arg in "$@"; do',
    '    if [ "$_kmux_expect_config_value" = "1" ]; then',
    '      case "$_kmux_arg" in',
    "        tui.notification_method=*) return 0 ;;",
    "      esac",
    '      _kmux_expect_config_value="0"',
    "      continue",
    "    fi",
    '    case "$_kmux_arg" in',
    "      --config|-c)",
    '        _kmux_expect_config_value="1"',
    "        ;;",
    "      --config=tui.notification_method=*|-ctui.notification_method=*)",
    "        return 0",
    "        ;;",
    "    esac",
    "  done",
    "  return 1",
    "}",
    "kmux_resolve_agent_hooks_feature() {",
    '  _kmux_agent_version_output="$("$KMUX_REAL_AGENT" --version 2>/dev/null || true)"',
    '  _kmux_agent_version=""',
    "  for _kmux_agent_version_token in $_kmux_agent_version_output; do",
    '    case "$_kmux_agent_version_token" in',
    "      [0-9]*.[0-9]*.[0-9]*)",
    '        _kmux_agent_version="${_kmux_agent_version_token%%-*}"',
    "        break",
    "        ;;",
    "    esac",
    "  done",
    '  _kmux_agent_major="${_kmux_agent_version%%.*}"',
    '  _kmux_agent_rest="${_kmux_agent_version#*.}"',
    '  _kmux_agent_minor="${_kmux_agent_rest%%.*}"',
    '  case "$_kmux_agent_major" in',
    "    ''|*[!0-9]*)",
    `      printf '%s\\n' ${wrapperPolicy.legacyHooksFeature}`,
    "      return 0",
    "      ;;",
    "  esac",
    '  case "$_kmux_agent_minor" in',
    "    ''|*[!0-9]*|\"$_kmux_agent_version\")",
    `      printf '%s\\n' ${wrapperPolicy.legacyHooksFeature}`,
    "      return 0",
    "      ;;",
    "  esac",
    `  if [ "$_kmux_agent_major" -gt 0 ] || [ "$_kmux_agent_minor" -ge ${wrapperPolicy.currentHooksFeatureMinor} ]; then`,
    `    printf '%s\\n' ${wrapperPolicy.currentHooksFeature}`,
    "  else",
    `    printf '%s\\n' ${wrapperPolicy.legacyHooksFeature}`,
    "  fi",
    "}",
    "kmux_log_agent_wrapper",
    "",
    'if [ "$KMUX_USE_AGENT_HOOKS" = "1" ]; then',
    '  KMUX_AGENT_HOOKS_FEATURE="$(kmux_resolve_agent_hooks_feature)"',
    '  set -- --enable "$KMUX_AGENT_HOOKS_FEATURE" "$@"',
    "fi",
    'if ! kmux_has_notification_method_override "$@"; then',
    `  set -- --config tui.notification_method=${wrapperPolicy.notificationMethod} "$@"`,
    "fi",
    'if [ -n "${KMUX_CLI_SESSION_FILE:-}" ]; then',
    `  set -- ${CLI_SESSION_CONFIG_ARGS} "$@"`,
    "fi",
    'exec "$KMUX_REAL_AGENT" "$@"',
    ""
  ].join("\n");
}
