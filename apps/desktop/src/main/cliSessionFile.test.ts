import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveCliConnection } from "../../../../packages/cli/src/socketPath";
import { prepareCliSessionFile } from "./cliSessionFile";

describe("CLI authentication for filtered agent shells", () => {
  it("isolates simultaneous PTYs and expires the closed generation", () => {
    const env: NodeJS.ProcessEnv = {
      KMUX_AUTH_TOKEN: "first-token",
      KMUX_SOCKET_PATH: "/tmp/kmux-one.sock"
    };
    const first = prepareCliSessionFile(
      env.KMUX_SOCKET_PATH!,
      env.KMUX_AUTH_TOKEN!
    )!;
    const firstPath = first.path;
    const secondEnv: NodeJS.ProcessEnv = {
      ...env,
      KMUX_AUTH_TOKEN: "second-token",
      KMUX_SOCKET_PATH: "/tmp/kmux-two.sock"
    };
    const second = prepareCliSessionFile(
      secondEnv.KMUX_SOCKET_PATH!,
      secondEnv.KMUX_AUTH_TOKEN!
    )!;
    const secondPath = second.path;
    try {
      expect(statSync(dirname(firstPath)).mode & 0o077).toBe(0);
      expect(statSync(firstPath).mode & 0o077).toBe(0);
      expect(
        resolveCliConnection({ KMUX_CLI_SESSION_FILE: firstPath })
      ).toEqual({
        socketPath: env.KMUX_SOCKET_PATH,
        authToken: env.KMUX_AUTH_TOKEN
      });
      expect(() =>
        resolveCliConnection({
          KMUX_CLI_SESSION_FILE: firstPath,
          KMUX_SOCKET_PATH: secondEnv.KMUX_SOCKET_PATH
        })
      ).toThrow("Invalid or expired");
      first.close();
      expect(existsSync(firstPath)).toBe(false);
      expect(() =>
        resolveCliConnection({ KMUX_CLI_SESSION_FILE: firstPath })
      ).toThrow("Invalid or expired");
      expect(
        resolveCliConnection({ KMUX_CLI_SESSION_FILE: secondPath })
      ).toEqual({
        socketPath: secondEnv.KMUX_SOCKET_PATH,
        authToken: secondEnv.KMUX_AUTH_TOKEN
      });
    } finally {
      first.close();
      second.close();
    }
  });
});
