import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { logDiagnostics } from "../shared/diagnostics";

// The desktop main process owns this file. Agents with filtered shell environments can pass
// its path to the CLI without recording the session token in their argv.
export function prepareCliSessionFile(socketPath: string, authToken: string) {
  let dir: string | undefined;
  const close = () => {
    if (!dir) return;
    try {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    } catch (error) {
      logDiagnostics("pty-host.cli-session.cleanup-failed", {
        error: String(error)
      });
    }
  };
  try {
    dir = mkdtempSync(join(tmpdir(), "kmux-cli-"));
    const path = join(dir, "session.json");
    writeFileSync(path, JSON.stringify({ socketPath, authToken }), {
      flag: "wx",
      mode: 0o600
    });
    return { path, close };
  } catch (error) {
    close();
    // Ordinary terminal programs can still use their inherited socket credentials.
    logDiagnostics("pty-host.cli-session.create-failed", {
      error: String(error)
    });
  }
}
