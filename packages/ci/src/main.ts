import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Command from "effect/cli/Command";
import { Digest } from "effect/crypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as Cli from "./Cli.ts";

Cli.command.pipe(
  Command.run({ version: "0.0.0" }),
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto)),
  NodeRuntime.runMain,
);
