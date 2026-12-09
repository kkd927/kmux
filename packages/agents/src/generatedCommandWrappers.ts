import rawDefinitions from "../generated/command-wrappers.json";

import type { ResolvedAgentCommandWrapperDefinition } from "./contracts";

export const GENERATED_AGENT_COMMAND_WRAPPERS = Object.freeze(
  rawDefinitions as readonly ResolvedAgentCommandWrapperDefinition[]
);

// Expanded by the destination shell, where the current PTY owns the file.
export const CLI_SESSION_CONFIG_ARGS =
  '--config "shell_environment_policy.set.KMUX_CLI_SESSION_FILE=$KMUX_CLI_SESSION_FILE"';
