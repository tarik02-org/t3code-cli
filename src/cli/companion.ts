import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";

import { runCompanionDaemon } from "../companion/daemon.ts";
import { defaultCompanionPort } from "../companion/paths.ts";
import {
  companionDaemonPlatformLayer,
  connectStoredEnvironment,
  makeCompanionAgentSender,
} from "../companion/runtime.ts";
import { T3Version } from "../version/service.ts";
import { extraArgsConfig } from "./extra-args.ts";

const runCommand = Command.make(
  "run",
  {
    port: Flag.Int("port").pipe(
      Flag.withDescription(`Local port of the MCP endpoint (default ${defaultCompanionPort})`),
      Flag.withDefault(defaultCompanionPort),
    ),
    logFile: Flag.String("log-file").pipe(
      Flag.withDescription("Append logs to this file instead of stderr"),
      Flag.optional,
    ),
    ...extraArgsConfig,
  },
  ({ port, logFile }) => {
    const program = Effect.gen(function* () {
      const version = yield* T3Version;
      return yield* runCompanionDaemon(
        { port, version: version.version },
        connectStoredEnvironment,
        makeCompanionAgentSender,
      ).pipe(Effect.provide(companionDaemonPlatformLayer(port)));
    });
    return Option.isNone(logFile)
      ? program
      : program.pipe(
          Effect.provide(
            Logger.layer([Logger.toFile(Logger.formatLogFmt, logFile.value, { flag: "a" })]),
          ),
        );
  },
).pipe(Command.withDescription("run the companion in the foreground"));

export function createCompanionCommand() {
  return Command.make("companion").pipe(
    Command.withDescription(
      "daemon that wakes a thread when a thread it follows ends its turn, over MCP (http://127.0.0.1:<port>/mcp)",
    ),
    Command.withSubcommands([runCommand]),
  );
}
