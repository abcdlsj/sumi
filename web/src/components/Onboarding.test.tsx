import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type BootstrapData } from "../api";
import { capturePairingFromURL, readPendingPairing } from "../pairing";
import { Onboarding } from "./Onboarding";
import { ComputerStep, ConnectComputerModal, ThisComputerBanner } from "./Setup";

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

const noop = () => {};
const user = { id: "u1", email: "li.si@example.com", display_name: "li_si", created_at: "" };
const emptyBoot = {
  space: { id: "sp", slug: "li-si-studio", name: "S", accent: "flame", owner_member_id: "m", event_seq: 1, created_at: "" },
  current_member: { id: "m", space_id: "sp", kind: "human", display_name: "li_si", access_level: "owner", created_at: "" },
  members: [],
  conversations: [],
  inbox: [],
  tasks: [],
  computers: [],
} as BootstrapData;

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("Onboarding", () => {
  it("registers with a display name derived from the email", async () => {
    const register = vi.spyOn(api, "register").mockResolvedValue({ user });
    const onAuth = vi.fn();
    wrap(
      <Onboarding step="account" user={null} spaceSlug="" onAuthenticated={onAuth} onSpaceCreated={noop} onComputerDone={noop} onFinish={noop} onLogout={noop} />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Create account" }));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "li.si@example.com" } });
    expect((screen.getByLabelText("Display name") as HTMLInputElement).value).toBe("li_si");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret-123" } });
    fireEvent.submit(screen.getByLabelText("Password").closest("form")!);
    await waitFor(() => expect(register).toHaveBeenCalledWith("li.si@example.com", "secret-123", "li_si"));
    expect(onAuth).toHaveBeenCalled();
  });

  it("shows a wrong-password error inline on sign-in failure", async () => {
    const { ApiError } = await import("../api");
    vi.spyOn(api, "login").mockRejectedValue(new ApiError(401, "unauthenticated", "invalid credentials"));
    wrap(
      <Onboarding step="account" user={null} spaceSlug="" onAuthenticated={noop} onSpaceCreated={noop} onComputerDone={noop} onFinish={noop} onLogout={noop} />,
    );
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrongpass" } });
    fireEvent.submit(screen.getByLabelText("Password").closest("form")!);
    expect(await screen.findByText("Email or password is incorrect.")).toBeTruthy();
  });

  it("derives the space slug from its name", async () => {
    const create = vi.spyOn(api, "createSpace").mockResolvedValue({ space: { ...emptyBoot.space, slug: "acme-lab" }, member: emptyBoot.current_member });
    const onCreated = vi.fn();
    wrap(
      <Onboarding step="space" user={user} spaceSlug="" onAuthenticated={noop} onSpaceCreated={onCreated} onComputerDone={noop} onFinish={noop} onLogout={noop} />,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Acme Lab!" } });
    fireEvent.click(screen.getByRole("button", { name: "Create space" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith("acme-lab", "Acme Lab!"));
    expect(onCreated).toHaveBeenCalledWith("acme-lab");
  });

  it("confirms a desktop pairing only after an explicit click", async () => {
    window.history.replaceState(null, "", "/?pair=p-1&code=K7QX4M");
    capturePairingFromURL();
    expect(window.location.search).toBe("");
    expect(readPendingPairing()).toEqual({ id: "p-1", code: "K7QX4M" });

    vi.spyOn(api, "bootstrap").mockResolvedValue(emptyBoot);
    vi.spyOn(api, "getPairing").mockResolvedValue({
      pairing: { id: "p-1", hostname: "studio.local", os: "macos", status: "pending", expires_at: "" },
    });
    const confirm = vi.spyOn(api, "confirmPairing").mockResolvedValue({
      computer: { id: "c1", owner_member_id: "m", name: "studio", hostname: "studio.local", os: "macos", connection_status: "offline", created_at: "" },
    });
    wrap(
      <Onboarding step="computer" user={user} spaceSlug="li-si-studio" onAuthenticated={noop} onSpaceCreated={noop} onComputerDone={noop} onFinish={noop} onLogout={noop} />,
    );
    const btn = await screen.findByRole("button", { name: "Connect this computer" });
    expect(screen.getByText("K7QX4M")).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(btn);
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("p-1", "K7QX4M", "studio"));
    expect(readPendingPairing()).toBeNull();
  });

  it("renders dedicated remote sign-in view without 4-step onboarding when connected to a remote server", async () => {
    sessionStorage.setItem("sumi.shell", "desktop");
    sessionStorage.setItem("sumi.desktop.control", "http://127.0.0.1:55123");
    sessionStorage.setItem("sumi.desktop.token", "tok123");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          server_url: "http://127.0.0.1:8088",
          default_local_url: "http://127.0.0.1:8087",
          is_local: false,
          computer_status: "waiting for confirmation",
        }),
        { status: 200 },
      ),
    );

    wrap(
      <Onboarding step="account" user={null} spaceSlug="" onAuthenticated={noop} onSpaceCreated={noop} onComputerDone={noop} onFinish={noop} onLogout={noop} />,
    );

    expect(await screen.findByText("Sign in to remote server")).toBeTruthy();
    expect(screen.getAllByText("127.0.0.1:8088").length).toBeGreaterThan(0);
    expect(screen.queryByLabelText("Setup progress")).toBeNull();
  });

  it("lets users customize the Server URL when generating a manual connect command", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(emptyBoot);
    vi.spyOn(api, "pairComputer").mockResolvedValue({
      computer: { id: "c1", owner_member_id: "m", name: "tailscale-box", hostname: "tailscale-box", os: "linux", connection_status: "offline", created_at: "" },
      token: "tok-xyz",
    });

    wrap(<ComputerStep spaceSlug="li-si-studio" onNext={noop} />);

    fireEvent.change(screen.getByLabelText("Computer name"), { target: { value: "tailscale-box" } });
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://100.64.0.10:8087/" } });
    fireEvent.click(screen.getByRole("button", { name: "Generate connect command" }));

    expect(await screen.findByText("sumi computer --server http://100.64.0.10:8087 --token tok-xyz")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Server URL reachable from this computer"), {
      target: { value: "https://sumi.tailnet.ts.net" },
    });
    expect(screen.getByText("sumi computer --server https://sumi.tailnet.ts.net --token tok-xyz")).toBeTruthy();
  });

  it("shows on-demand ThisComputerBanner only when desktop is unpaired and starts pairing on click", async () => {
    sessionStorage.setItem("sumi.shell", "desktop");
    sessionStorage.setItem("sumi.desktop.control", "http://127.0.0.1:55123");
    sessionStorage.setItem("sumi.desktop.token", "tok123");

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/desktop/server")) {
        return new Response(
          JSON.stringify({
            server_url: "https://remote.sumi.team",
            default_local_url: "http://127.0.0.1:8087",
            is_local: false,
            computer_status: "not paired",
            has_computer_token: false,
            hostname: "macbook.local",
            os: "macos",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/desktop/computer/pair")) {
        return new Response(
          JSON.stringify({ id: "p-99", code: "Z9Y8X7", hostname: "macbook.local", os: "macos" }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.spyOn(api, "getPairing").mockResolvedValue({
      pairing: { id: "p-99", hostname: "macbook.local", os: "macos", status: "pending", expires_at: "" },
    });

    wrap(<ThisComputerBanner spaceSlug="li-si-studio" />);

    const btn = await screen.findByRole("button", { name: "Connect this computer" });
    expect(screen.getByText("macbook")).toBeTruthy();
    fireEvent.click(btn);

    expect(await screen.findByText("Z9Y8X7")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:55123/desktop/computer/pair",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("scans Tailnet peers in ConnectComputerModal and supports 1-click SSH install/connect and manual prefill", async () => {
    vi.spyOn(api, "discoverTailnetComputers").mockResolvedValue({
      available: true,
      self_hostname: "mbp14",
      self_ip: "100.64.0.1",
      suggested_server_url: "https://mbp14.tail123.ts.net:8087",
      peers: [
        {
          id: "p-ssh",
          hostname: "dev-box",
          ip: "100.64.0.2",
          os: "linux",
          online: true,
          connected: false,
          ssh_reachable: true,
          sumi_installed: false,
        },
        {
          id: "p-manual",
          hostname: "mini-mac",
          ip: "100.64.0.3",
          os: "macos",
          online: true,
          connected: false,
          ssh_reachable: false,
        },
      ],
    });
    const connectSpy = vi.spyOn(api, "connectTailnetComputer").mockResolvedValue({
      computer: { id: "c-new", owner_member_id: "m", name: "dev-box", hostname: "dev-box", os: "linux", connection_status: "offline", created_at: "" },
      installed: true,
      started: true,
      version: "6.16.0",
    });
    const onConnected = vi.fn();

    wrap(<ConnectComputerModal open spaceSlug="li-si-studio" onClose={noop} onConnected={onConnected} />);

    fireEvent.click(screen.getByLabelText("Scan Tailnet machines"));
    expect(await screen.findByText("dev-box")).toBeTruthy();
    expect(screen.getByText("SSH · auto-install")).toBeTruthy();
    expect(screen.getByText("Manual")).toBeTruthy();

    // Clicking a non-SSH peer prefills the manual form.
    fireEvent.click(screen.getByText("mini-mac"));
    expect((screen.getByLabelText("Computer name") as HTMLInputElement).value).toBe("mini-mac");
    expect((screen.getByLabelText("Server URL") as HTMLInputElement).value).toBe("https://mbp14.tail123.ts.net:8087");

    // Selecting an SSH-reachable peer switches to 1-click install & connect.
    fireEvent.click(screen.getByText("dev-box"));
    const connectBtn = screen.getByRole("button", { name: "Install & connect (1)" });
    fireEvent.click(connectBtn);

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledWith("li-si-studio", {
        peer_id: "p-ssh",
        name: "dev-box",
        server_url: "https://mbp14.tail123.ts.net:8087",
        install_if_missing: true,
      });
    });
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("keeps a manually entered server URL when Tailnet discovery returns", async () => {
    const discover = vi.spyOn(api, "discoverTailnetComputers").mockResolvedValue({
      available: true,
      suggested_server_url: "https://mac.tail123.ts.net:8087",
      peers: [],
    });
    wrap(<ConnectComputerModal open spaceSlug="li-si-studio" onClose={noop} />);
    const input = screen.getByLabelText("Server URL") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "https://server.example" } });
    fireEvent.click(screen.getByLabelText("Scan Tailnet machines"));
    await screen.findByText(/No other online Mac/);
    expect(discover).toHaveBeenCalled();
    expect(input.value).toBe("https://server.example");
  });

  it("includes download/install curl in generated command when checkbox is checked before generating", async () => {
    vi.spyOn(api, "pairComputer").mockResolvedValue({
      computer: { id: "c-2", owner_member_id: "m", name: "fresh-linux", hostname: "fresh-linux", os: "linux", connection_status: "offline", created_at: "" },
      token: "tok-install",
    });

    wrap(<ConnectComputerModal open spaceSlug="li-si-studio" onClose={noop} />);

    fireEvent.change(screen.getByLabelText("Computer name"), { target: { value: "fresh-linux" } });
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://100.64.0.1:8087" } });
    fireEvent.click(screen.getByLabelText("Include install curl"));
    fireEvent.click(screen.getByRole("button", { name: "Generate command" }));

    const cmd = await screen.findByText(/Could not get the latest Sumi version/);
    expect(cmd.textContent).toContain("curl -fsSL");
    expect(cmd.textContent).toContain('exec "$BIN" computer --server "$1" --token "$2"');
    expect(cmd.textContent).toMatch(/ sh http:\/\/100\.64\.0\.1:8087 tok-install$/);

    // Unchecking on the generated view switches back to the plain command.
    fireEvent.click(screen.getByLabelText("Include install curl"));
    expect(screen.getByText("sumi computer --server http://100.64.0.1:8087 --token tok-install")).toBeTruthy();
  });
});
