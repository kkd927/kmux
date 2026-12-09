import { basename } from "node:path";
import { formatAgentCommandForShell } from "@kmux/core";

import type { ResolvedAgentLaunchPolicy } from "./command";
import {
  CLI_SESSION_CONFIG_ARGS,
  GENERATED_AGENT_COMMAND_WRAPPERS
} from "./generatedCommandWrappers";

// An explicit Codex path bypasses the PATH wrapper. Expand the reference in
// the destination PTY so a saved resume instruction also gets the new session.
export function formatLocalAgentCommand(
  policy: ResolvedAgentLaunchPolicy
): string {
  const command = formatAgentCommandForShell([policy.command, ...policy.args]);
  if (!policy.command.includes("/")) return command;
  const wrapper = GENERATED_AGENT_COMMAND_WRAPPERS.find(
    (entry) => entry.agentId === policy.agentId
  );
  if (!wrapper) return command;
  if (basename(policy.command) !== wrapper.executable) {
    // A configured launcher may consume an interpreter script or options before
    // forwarding its remaining arguments to the provider.
    return [command, CLI_SESSION_CONFIG_ARGS].join(" ");
  }
  return [
    formatAgentCommandForShell([policy.command]),
    CLI_SESSION_CONFIG_ARGS,
    formatAgentCommandForShell(policy.args)
  ]
    .filter(Boolean)
    .join(" ");
}
