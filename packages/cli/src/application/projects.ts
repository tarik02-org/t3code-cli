import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { CliRuntime } from "../cli/runtime/service.ts";
import { T3Orchestration } from "@t3code-tools/client/orchestration/service.ts";
import { ProjectLookupError } from "@t3code-tools/client/domain/error.ts";
import { resolveProjectScope } from "@t3code-tools/client/domain/helpers.ts";
import { makeProjectCreateMutation, makeProjectDeleteMutation } from "./project-commands.ts";
import { T3ProjectApplication, type T3ProjectApplicationService } from "./service.ts";

export const makeProjectApplication = Effect.fn("makeProjectApplication")(function* () {
  const orchestration = yield* T3Orchestration;
  const crypto = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const cliRuntime = yield* CliRuntime;
  const loadShell: T3ProjectApplicationService["loadShell"] = Effect.fn(
    "T3ApplicationLive.loadShell",
  )(function* () {
    return yield* orchestration.getShellSnapshot();
  });
  const resolveProject: T3ProjectApplicationService["resolveProject"] = Effect.fn(
    "T3ApplicationLive.resolveProject",
  )(function* (projectRef: string) {
    const snapshot = yield* orchestration.getShellSnapshot();
    const scope = yield* resolveProjectScope(snapshot, {
      ref: projectRef,
    }).pipe(Effect.provideService(Path.Path, path));
    if (scope === undefined) {
      return yield* Effect.fail(
        new ProjectLookupError({
          message: `project not found: ${projectRef}`,
          ref: projectRef,
        }),
      );
    }
    return scope.project;
  });
  const addProject: T3ProjectApplicationService["addProject"] = Effect.fn(
    "T3ApplicationLive.addProject",
  )(function* (projectInput: { readonly path: string; readonly title?: string }) {
    const mutation = yield* makeProjectCreateMutation({
      ...projectInput,
      cwd: cliRuntime.cwd,
    }).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(SecureRandom.SecureRandom, crypto),
    );
    const project = yield* orchestration.mutateProject(mutation);
    return { project };
  });
  const deleteProject: T3ProjectApplicationService["deleteProject"] = Effect.fn(
    "T3ApplicationLive.deleteProject",
  )(function* (input: { readonly projectId: string; readonly force?: boolean }) {
    const mutation = yield* makeProjectDeleteMutation({
      projectId: input.projectId,
      ...(input.force === true ? { force: true } : {}),
    }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
    yield* orchestration.mutateProject(mutation);
    return { projectId: input.projectId };
  });

  return T3ProjectApplication.of({
    loadShell,
    addProject,
    resolveProject,
    deleteProject,
  });
});
