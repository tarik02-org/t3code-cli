import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadProjection,
} from "@tarik02/t3code-client/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { InboxWakeMode } from "../db/schema.ts";
import type {
  CompanionEnvironmentError,
  CompanionSendError,
  CompanionUnknownEnvironmentError,
} from "./error.ts";

/** What the companion does on one of the gateway's environments. */
export interface CompanionEnvironment {
  readonly environmentId: string;
  readonly slug: string;
  /** A thread with its runs, requests and latest messages, without its whole history. */
  readonly readThread: (
    threadId: string,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, CompanionEnvironmentError>;
  /** The environment's shell stream: a thread list, then each thread's changes. */
  readonly watchShell: Stream.Stream<OrchestrationV2ShellStreamItem, CompanionEnvironmentError>;
  /** Queues or steers a message into a thread as an agent, through the relay's MCP client at `access`. */
  readonly sendAgentMessage: (input: {
    readonly threadId: string;
    readonly message: string;
    readonly requestId: string;
    readonly access: McpAccess;
    readonly wake?: InboxWakeMode;
  }) => Effect.Effect<void, CompanionSendError>;
}

export class CompanionEnvironments extends Context.Service<
  CompanionEnvironments,
  {
    readonly resolve: (
      environmentId: string,
    ) => Effect.Effect<CompanionEnvironment, CompanionUnknownEnvironmentError>;
  }
>()("@t3code-gateway/server/companion/environments/CompanionEnvironments") {}
