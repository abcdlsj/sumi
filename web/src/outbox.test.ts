import { beforeEach, describe, expect, it } from "vitest";
import { clearOutboxForTests, enqueueOutboxMessage, isRetryableSendError, listOutboxMessages, removeOutboxMessage } from "./outbox";

describe("outbox", () => {
  beforeEach(() => {
    clearOutboxForTests();
  });

  it("enqueues, lists by conversation, and removes messages", () => {
    const a = enqueueOutboxMessage({ spaceSlug: "studio", convID: "c1", bodyMarkdown: "hello" });
    enqueueOutboxMessage({ spaceSlug: "studio", convID: "c2", bodyMarkdown: "other" });

    expect(listOutboxMessages("studio", "c1")).toHaveLength(1);
    expect(listOutboxMessages("studio", "c1")[0].bodyMarkdown).toBe("hello");

    removeOutboxMessage(a.id);
    expect(listOutboxMessages("studio", "c1")).toHaveLength(0);
    expect(listOutboxMessages("studio", "c2")).toHaveLength(1);
  });

  it("classifies network and 502/503 errors as retryable, 4xx as non-retryable", () => {
    expect(isRetryableSendError(new TypeError("Load failed"))).toBe(true);
    expect(isRetryableSendError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isRetryableSendError({ status: 502, message: "Bad Gateway" })).toBe(true);
    expect(isRetryableSendError({ status: 400, message: "invalid_argument" })).toBe(false);
    expect(isRetryableSendError({ status: 403, message: "permission_denied" })).toBe(false);
  });
});
