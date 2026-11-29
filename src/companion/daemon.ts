import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import {
  CompanionEnvironmentsLive,
  type ConnectEnvironment,
  type MakeAgentSender,
} from "./environments.ts";
import { CompanionFollows, CompanionFollowsLive } from "./follows.ts";
import { CompanionMcpLive, companionMcpPath } from "./mcp.ts";
import { runCompanionWatcher } from "./watcher.ts";

/**
 * Runs the companion until interrupted. The entry point provides the `HttpServer` that listens
 * on `port`, so this module stays platform-neutral.
 */
export const runCompanionDaemon = Effect.fn("runCompanionDaemon")(function* <E, R, RA>(
  options: { readonly port: number; readonly version: string },
  connect: ConnectEnvironment<E, R>,
  makeAgentSender: MakeAgentSender<RA>,
) {
  const core = CompanionFollowsLive.pipe(
    Layer.provideMerge(CompanionEnvironmentsLive(connect, makeAgentSender)),
  );
  const services = yield* Layer.build(
    HttpRouter.serve(CompanionMcpLive(options.version), { disableLogger: true }).pipe(
      Layer.provideMerge(core),
    ),
  );
  yield* Effect.forkScoped(runCompanionWatcher().pipe(Effect.provide(services)));
  yield* Effect.forkScoped(Context.get(services, CompanionFollows).run);
  yield* Effect.logInfo(
    `companion listening on http://127.0.0.1:${options.port}${companionMcpPath}`,
  );
  return yield* Effect.never;
}, Effect.scoped);
