import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { env as processEnv } from "node:process";

import { resolveAppPaths } from "@kmux/persistence";

export interface ResolveCliSocketPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
}

export function resolveCliSocketPath({
  env = processEnv,
  homeDir = env.HOME ?? homedir(),
  platform = process.platform,
  uid = process.getuid?.()
}: ResolveCliSocketPathOptions = {}): string {
  const explicitSocketPath = env.KMUX_SOCKET_PATH?.trim();
  if (explicitSocketPath) {
    return explicitSocketPath;
  }
  return resolveAppPaths({
    homeDir,
    env,
    platform,
    uid
  }).socketPath;
}

export function resolveCliConnection(env: NodeJS.ProcessEnv): {
  socketPath: string;
  authToken?: string;
} {
  const sessionFile = env.KMUX_CLI_SESSION_FILE;
  if (!sessionFile || (env.KMUX_SOCKET_PATH && env.KMUX_AUTH_TOKEN)) {
    return {
      socketPath: resolveCliSocketPath({ env }),
      authToken: env.KMUX_AUTH_TOKEN
    };
  }

  // A filtered environment may still contain half of the original pair.
  // Never combine one session's endpoint with another session's credential.
  try {
    const { socketPath, authToken } = JSON.parse(
      readFileSync(sessionFile, "utf8")
    );
    if (
      typeof socketPath === "string" &&
      isAbsolute(socketPath) &&
      typeof authToken === "string" &&
      authToken &&
      (!env.KMUX_SOCKET_PATH || env.KMUX_SOCKET_PATH === socketPath) &&
      (!env.KMUX_AUTH_TOKEN || env.KMUX_AUTH_TOKEN === authToken)
    ) {
      return { socketPath, authToken };
    }
  } catch {
    // JSON parser errors can include the private file contents.
  }
  throw new Error("Invalid or expired kmux CLI session file");
}
