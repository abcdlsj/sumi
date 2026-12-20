import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../api";
import { formatMeetingClock, isMeetingCardMessage, MeetingCard, parseMeetingCard, speakerLabel } from "./Meeting";

afterEach(() => cleanup());

function card(payload: Record<string, unknown>): Message {
  return {
    id: "m-meet",
    space_id: "s",
    conversation_id: "c-build",
    seq: 3,
    author_member_id: "m-lisi",
    author_display_name: "Lisi",
    author_kind: "human",
    kind: "action",
    body_markdown: "",
    action_kind: "meeting",
    payload_json: JSON.stringify(payload),
    created_at: "2026-12-20T07:00:00Z",
  };
}

describe("meeting helpers", () => {
  it("labels speakers by capture source", () => {
    expect(speakerLabel({ source: "mic" }, "mic+system")).toBe("我");
    expect(speakerLabel({ source: "system" }, "mic+system")).toBe("对方");
    expect(speakerLabel({ source: "mic" }, "mic")).toBe("现场");
    expect(speakerLabel({ source: "mic", speaker: "说话人 2" }, "mic")).toBe("说话人 2");
  });

  it("formats offsets as mm:ss and h:mm:ss", () => {
    expect(formatMeetingClock(0)).toBe("00:00");
    expect(formatMeetingClock(65_400)).toBe("01:05");
    expect(formatMeetingClock(3_725_000)).toBe("1:02:05");
  });

  it("only treats meeting action messages with a valid payload as cards", () => {
    expect(isMeetingCardMessage(card({ meeting_id: "x" }))).toBe(true);
    expect(isMeetingCardMessage({ kind: "system", action_kind: "meeting" })).toBe(false);
    expect(parseMeetingCard("{}")).toBeNull();
    expect(parseMeetingCard("not json")).toBeNull();
  });
});

describe("MeetingCard", () => {
  it("shows an ended meeting with duration, line count, and links to notes and thread", () => {
    const onOpenThread = vi.fn();
    const onOpenArtifact = vi.fn();
    render(
      <MeetingCard
        message={card({
          meeting_id: "meet-1",
          thread_conversation_id: "th-1",
          title: "Weekly sync",
          status: "done",
          agent_display_name: "Ink",
          segment_count: 42,
          duration_ms: 1_830_000,
          artifact_id: "art-1",
          artifact_slug: "meeting-notes-weekly-sync",
        })}
        onOpenThread={onOpenThread}
        onOpenArtifact={onOpenArtifact}
      />,
    );
    expect(screen.getByText("Weekly sync")).toBeTruthy();
    expect(screen.getByText("Ended")).toBeTruthy();
    expect(screen.getByText("30:30")).toBeTruthy();
    expect(screen.getByText("Notes by Ink · 42 lines")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(onOpenArtifact).toHaveBeenCalledWith("art-1");
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    expect(onOpenThread).toHaveBeenCalledWith("th-1");
  });

  it("shows a live meeting started on another device as Live with a transcript link", () => {
    render(
      <MeetingCard
        message={card({ meeting_id: "meet-2", thread_conversation_id: "th-2", title: "Design review", status: "recording" })}
        onOpenThread={() => undefined}
        onOpenArtifact={() => undefined}
      />,
    );
    expect(screen.getByText("Live")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Transcript" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Notes" })).toBeNull();
  });
});
