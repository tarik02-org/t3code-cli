import "vite-plus/test/config";

import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import type { OrchestrationV2ShellStreamItem } from "@tarik02/t3code-client/contracts";

import { isThreadListSnapshot, nextReconnectDelay } from "./watcher.ts";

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

describe("nextReconnectDelay", () => {
  it("doubles after each failed attempt, up to two minutes", () => {
    assert.equal(nextReconnectDelay(5_000, false), 10_000);
    assert.equal(nextReconnectDelay(80_000, false), 120_000);
    assert.equal(nextReconnectDelay(120_000, false), 120_000);
  });

  it("starts over after a stream that stayed up", () => {
    assert.equal(nextReconnectDelay(120_000, true), 5_000);
  });
});
