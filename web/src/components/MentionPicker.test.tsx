import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Member } from "../api";
import { MentionPopup, useMentionPicker } from "./MentionPicker";

afterEach(cleanup);

function makeMember(id: string, display_name: string, kind: "human" | "agent" = "agent"): Member {
  return {
    id,
    space_id: "s1",
    kind,
    display_name,
    access_level: kind === "human" ? "owner" : "member",
    permissions: [],
    created_at: "2026-01-01T00:00:00Z",
    ...(kind === "agent"
      ? {
          agent: {
            role_text: "",
            driver_kind: "acp" as const,
            runtime_state: "idle" as const,
          },
        }
      : {}),
  };
}

const human = makeMember("m-human", "abcdlsj", "human");
const ink = makeMember("m-ink", "Ink", "agent");
const ship = makeMember("m-ship", "Ship", "agent");

function Harness({ members, allowAll = false }: { members: Member[]; allowAll?: boolean }) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const picker = useMentionPicker({
    members,
    allowAll,
    selfID: human.id,
    value,
    onChange: setValue,
    inputRef,
  });

  return (
    <div className="relative">
      <MentionPopup picker={picker} />
      <textarea
        ref={inputRef}
        aria-label="Composer"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          picker.detect();
        }}
        onKeyDown={(e) => {
          picker.handleKeyDown(e);
        }}
      />
    </div>
  );
}

describe("MentionPicker @all support", () => {
  it("shows @all at the top in groups with more than 2 members and inserts @all on click", () => {
    render(<Harness members={[human, ink, ship]} allowAll />);
    const input = screen.getByLabelText("Composer") as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    const options = screen.getAllByRole("option");
    expect(options.map((el) => el.textContent)).toEqual([
      "@allEveryone · 3",
      "InkAgent",
      "ShipAgent",
    ]);

    fireEvent.click(options[0]);
    expect(input.value).toBe("@all ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("filters @all by prefix and hides it on unrelated queries", () => {
    render(<Harness members={[human, ink, ship]} allowAll />);
    const input = screen.getByLabelText("Composer") as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: "@al", selectionStart: 3 } });
    expect(screen.getAllByRole("option").map((el) => el.textContent)).toEqual(["@allEveryone · 3"]);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("@all ");

    fireEvent.change(input, { target: { value: "@in", selectionStart: 3 } });
    expect(screen.getAllByRole("option").map((el) => el.textContent)).toEqual(["InkAgent"]);
  });

  it("hides @all in groups with 2 or fewer members", () => {
    render(<Harness members={[human, ink]} allowAll />);
    const input = screen.getByLabelText("Composer") as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    expect(screen.getAllByRole("option").map((el) => el.textContent)).toEqual(["InkAgent"]);
  });

  it("never shows @all when allowAll is false (e.g. DMs)", () => {
    render(<Harness members={[human, ink, ship]} allowAll={false} />);
    const input = screen.getByLabelText("Composer") as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    expect(screen.getAllByRole("option").map((el) => el.textContent)).toEqual(["InkAgent", "ShipAgent"]);
  });
});
