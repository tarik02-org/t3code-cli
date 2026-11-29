import "vite-plus/test/config";

import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  callerMessages,
  defaultYieldSeconds,
  deliveryRoute,
  emptyYield,
  maxYieldSeconds,
  yieldSeconds,
} from "./yield.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);

describe("callerMessages", () => {
  const since = 1_000;

  it("returns what the user or another agent sent while the caller waited", () => {
    assert.deepStrictEqual(
      callerMessages(
        [
          { role: "user", text: "the request that started the turn", createdAt: at(since - 1) },
          { role: "assistant", text: "working", createdAt: at(since + 1) },
          { role: "user", text: "stop and check #12", createdBy: "user", createdAt: at(since + 2) },
          { role: "user", text: "child finished", createdBy: "agent", createdAt: at(since + 3) },
        ],
        since,
      ),
      [
        { from: "user", text: "stop and check #12" },
        { from: "agent", text: "child finished" },
      ],
    );
  });

  it("does not count the companion's own notices", () => {
    assert.deepStrictEqual(
      callerMessages(
        [
          {
            role: "user",
            text: "DONE <t3-thread://v2/env/thread>: ALPHA",
            createdBy: "agent",
            createdAt: at(since + 1),
          },
        ],
        since,
      ),
      [],
    );
  });
});

describe("deliveryRoute", () => {
  it("hands a waiting yield its batch even mid-turn, so no queued message repeats it", () => {
    assert.equal(deliveryRoute({ yielding: true, inTurn: true, coolingDown: true }), "yield");
  });

  it("queues a message only between turns", () => {
    assert.equal(deliveryRoute({ yielding: false, inTurn: true, coolingDown: false }), "hold");
    assert.equal(deliveryRoute({ yielding: false, inTurn: false, coolingDown: true }), "hold");
    assert.equal(deliveryRoute({ yielding: false, inTurn: false, coolingDown: false }), "send");
  });
});

describe("yieldSeconds", () => {
  it("defaults, and stays below the client's five-minute idle limit", () => {
    assert.equal(yieldSeconds(undefined), defaultYieldSeconds);
    assert.equal(yieldSeconds(60), 60);
    assert.equal(yieldSeconds(0), defaultYieldSeconds);
    assert.equal(yieldSeconds(3600), maxYieldSeconds);
    assert.isBelow(maxYieldSeconds, 300);
  });

  it("returns nothing on timeout, so the caller ends its turn", () => {
    assert.deepStrictEqual(emptyYield(true), { notices: null, messages: [], timedOut: true });
  });
});
