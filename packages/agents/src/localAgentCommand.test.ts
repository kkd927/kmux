import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  resolveBuiltinAgentLaunchPolicy,
  resolveBuiltinAgentResumePolicy
} from "./builtinRuntime";
import { formatLocalAgentCommand } from "./localAgentCommand";

it("passes the destination PTY's session file to an absolute executable on launch and resume", () => {
  const dir = mkdtempSync(join(tmpdir(), "kmux agent "));
  try {
    const command = join(dir, "codex");
    writeFileSync(command, '#!/bin/sh\nprintf "%s\\0" "$@"\n', { mode: 0o700 });
    const launch = resolveBuiltinAgentLaunchPolicy({
      agentId: "codex",
      settings: { command, args: ["--", "task with spaces"] }
    })!;
    const resume = resolveBuiltinAgentResumePolicy({
      agentId: "codex",
      sessionId: "saved-session",
      settings: { command }
    })!;
    for (const [policy, file] of [
      [launch, "/tmp/first session.json"],
      [resume, "/tmp/second $session.json"]
    ] as const) {
      const args = execFileSync(
        "/bin/sh",
        ["-c", formatLocalAgentCommand(policy)],
        {
          env: { KMUX_CLI_SESSION_FILE: file },
          encoding: "utf8"
        }
      ).split("\0");
      expect(args).toEqual([
        "--config",
        "shell_environment_policy.set.KMUX_CLI_SESSION_FILE=" + file,
        ...policy.args,
        ""
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
