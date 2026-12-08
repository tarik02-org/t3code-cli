import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import {
  ProjectId,
  type ProjectMutation,
  type ProjectScript,
} from "@tarik02/t3code-client/contracts";

import { makeCommandId } from "./command-id.ts";

export const makeProjectCreateMutation = Effect.fn("makeProjectCreateMutation")(function* (input: {
  readonly path: string;
  readonly title?: string;
  readonly cwd: string;
}) {
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const workspaceRoot = path.resolve(input.cwd, input.path);
  const title = input.title?.trim();
  return {
    type: "project.create",
    commandId: yield* makeCommandId("project-create"),
    projectId: ProjectId.make(yield* crypto.uuidV4()),
    title: title !== undefined && title.length > 0 ? title : path.basename(workspaceRoot),
    workspaceRoot,
  } satisfies Extract<ProjectMutation, { readonly type: "project.create" }>;
});

export const makeProjectDeleteMutation = Effect.fn("makeProjectDeleteMutation")(function* (input: {
  readonly projectId: string;
  readonly force?: boolean;
}) {
  return {
    type: "project.delete",
    commandId: yield* makeCommandId("project-delete"),
    projectId: ProjectId.make(input.projectId),
    ...(input.force === true ? { force: true } : {}),
  } satisfies Extract<ProjectMutation, { readonly type: "project.delete" }>;
});

export const makeProjectScriptsUpdateMutation = Effect.fn("makeProjectScriptsUpdateMutation")(
  function* (input: {
    readonly projectId: string;
    readonly scripts: ReadonlyArray<ProjectScript>;
  }) {
    return {
      type: "project.update",
      commandId: yield* makeCommandId("project-update"),
      projectId: ProjectId.make(input.projectId),
      scripts: input.scripts,
    } satisfies Extract<ProjectMutation, { readonly type: "project.update" }>;
  },
);
