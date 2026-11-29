import "vite-plus/test/config";

import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import type { OrchestrationV2ShellStreamItem } from "@t3tools/contracts";

import { isThreadListSnapshot } from "./watcher.ts";

type SnapshotItem = Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>;

describe("isThreadListSnapshot", () => {
  it("takes the authoritative snapshot as the thread list", () => {
    assert.isTrue(
      isThreadListSnapshot(
        fromPartial<SnapshotItem>({ kind: "snapshot", snapshot: { threads: [] } }),
      ),
    );
  });

  it("leaves a project-metadata refresh, which carries no threads, out", () => {
    assert.isFalse(
      isThreadListSnapshot(
        fromPartial<SnapshotItem>({
          kind: "snapshot",
          snapshot: { threads: [], archivedThreads: [] },
          resolvedRepositoryIdentityRoots: ["/repo"],
        }),
      ),
    );
  });
});
