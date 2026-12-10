import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Member, RetiredMember } from "../api";
import { AvatarSeedProvider, MemberAvatar } from "./Avatar";

const activeLin: Member = {
  id: "agent-new",
  space_id: "s1",
  kind: "agent",
  display_name: "Lin",
  access_level: "member",
  created_at: "2026-12-10T07:05:00Z",
  agent: {
    computer_id: "c1",
    role_text: "Replacement",
    avatar_seed: "preset:sprout",
    driver_kind: "builtin",
    driver_config: {},
    runtime_state: "idle",
  },
};

const retiredLin: RetiredMember = {
  id: "agent-old",
  kind: "agent",
  display_name: "Lin",
  role_text: "Original engineer",
  avatar_seed: "preset:mochi:coral",
  retired_at: "2026-12-10T07:00:00Z",
};

describe("AvatarSeedProvider and MemberAvatar", () => {
  it("preserves a retired agent's persisted avatar_seed and grays it out without a live status dot", () => {
    const { container } = render(
      <AvatarSeedProvider members={[activeLin]} retiredMembers={[retiredLin]}>
        <MemberAvatar id={retiredLin.id} name={retiredLin.display_name} kind="agent" size="md" state="offline" />
        <MemberAvatar id={activeLin.id} name={activeLin.display_name} kind="agent" size="md" state="idle" />
      </AvatarSeedProvider>,
    );

    const retiredImg = screen.getByRole("img", { name: "Lin (retired agent)" });
    expect(retiredImg.getAttribute("data-avatar-seed")).toBe("preset:mochi:coral");
    expect(retiredImg.getAttribute("data-avatar-retired")).toBe("true");
    expect(retiredImg.className).toContain("avatar-retired");

    const activeImg = screen.getByRole("img", { name: "Lin (agent)" });
    expect(activeImg.getAttribute("data-avatar-seed")).toBe("preset:sprout");
    expect(activeImg.getAttribute("data-avatar-retired")).toBeNull();
    expect(activeImg.className).not.toContain("avatar-retired");

    // Only the active agent renders a live StatusDot.
    expect(container.querySelectorAll('[title="Idle"]')).toHaveLength(1);
    expect(container.querySelectorAll('[title="Offline"]')).toHaveLength(0);
  });
});
