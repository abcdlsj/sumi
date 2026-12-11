import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { captureShellFromURL, getDesktopBridge } from "../shell";
import { DesktopServerTrigger } from "./DesktopServer";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  try {
    localStorage.removeItem("sumi.desktop.recent_servers");
  } catch {
    // Ignore when localStorage is unavailable in test env.
  }
  vi.restoreAllMocks();
});

describe("DesktopServer", () => {
  it("captures bridge coordinates from URL fragment and clears them from the address bar", () => {
    window.history.replaceState(null, "", "/?shell=desktop#desktop_control=http%3A%2F%2F127.0.0.1%3A55123&desktop_token=tok123");
    captureShellFromURL();
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("");
    expect(getDesktopBridge()).toEqual({ controlUrl: "http://127.0.0.1:55123", token: "tok123" });
  });

  it("renders nothing outside desktop shell", () => {
    const { container } = render(<DesktopServerTrigger variant="rail" />);
    expect(container.innerHTML).toBe("");
  });

  it("switches to a remote server, remembers it in recents, and surfaces unreachable errors inline", async () => {
    sessionStorage.setItem("sumi.desktop.control", "http://127.0.0.1:55123");
    sessionStorage.setItem("sumi.desktop.token", "tok123");

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server_url: "http://127.0.0.1:8087",
            default_local_url: "http://127.0.0.1:8087",
            is_local: true,
            computer_status: "online",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "server_unreachable", message: "server unreachable: https://dead.team" }), {
          status: 502,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server_url: "https://sumi.team",
            default_local_url: "http://127.0.0.1:8087",
            is_local: false,
            computer_status: "online",
          }),
          { status: 200 },
        ),
      );

    render(<DesktopServerTrigger variant="rail" />);
    const trigger = await screen.findByRole("button", { name: "Server: Local" });
    fireEvent.click(trigger);

    const input = screen.getByLabelText("Server URL");
    fireEvent.change(input, { target: { value: "https://dead.team" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect((await screen.findByRole("alert")).textContent).toContain("server unreachable");

    fireEvent.change(input, { target: { value: "https://sumi.team" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Server: sumi.team" })).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    if (typeof localStorage?.getItem === "function") {
      expect(JSON.parse(localStorage.getItem("sumi.desktop.recent_servers") || "[]")).toEqual(["https://sumi.team"]);
    }
  });

  it("saves and clears HTTP proxy via desktop control bridge", async () => {
    sessionStorage.setItem("sumi.desktop.control", "http://127.0.0.1:55123");
    sessionStorage.setItem("sumi.desktop.token", "tok123");

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server_url: "http://127.0.0.1:8087",
            default_local_url: "http://127.0.0.1:8087",
            is_local: true,
            computer_status: "online",
            http_proxy: "",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server_url: "http://127.0.0.1:8087",
            default_local_url: "http://127.0.0.1:8087",
            is_local: true,
            computer_status: "online",
            http_proxy: "http://127.0.0.1:7890",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server_url: "http://127.0.0.1:8087",
            default_local_url: "http://127.0.0.1:8087",
            is_local: true,
            computer_status: "online",
            http_proxy: "",
          }),
          { status: 200 },
        ),
      );

    render(<DesktopServerTrigger variant="rail" />);
    const trigger = await screen.findByRole("button", { name: "Server: Local" });
    fireEvent.click(trigger);

    const proxyInput = screen.getByLabelText("HTTP Proxy") as HTMLInputElement;
    const saveBtn = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(proxyInput, { target: { value: "http://127.0.0.1:7890" } });
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);

    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:55123/desktop/proxy",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ http_proxy: "http://127.0.0.1:7890" }),
      }),
    );

    fireEvent.change(proxyInput, { target: { value: "" } });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "http://127.0.0.1:55123/desktop/proxy",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ http_proxy: "" }),
      }),
    );
  });

  it("fills detected system proxy and tests proxy reachability", async () => {
    sessionStorage.setItem("sumi.desktop.control", "http://127.0.0.1:55123");
    sessionStorage.setItem("sumi.desktop.token", "tok123");

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server_url: "http://127.0.0.1:8087",
            default_local_url: "http://127.0.0.1:8087",
            is_local: true,
            computer_status: "online",
            http_proxy: "",
            system_http_proxy: "http://127.0.0.1:7890",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            http_proxy: "http://127.0.0.1:7890",
            latency_ms: 4,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            http_proxy: "http://127.0.0.1:9999",
            message: "cannot reach proxy 127.0.0.1:9999: connection refused",
          }),
          { status: 200 },
        ),
      );

    render(<DesktopServerTrigger variant="rail" />);
    const trigger = await screen.findByRole("button", { name: "Server: Local" });
    fireEvent.click(trigger);

    const useSystemBtn = screen.getByRole("button", { name: "Use system proxy (http://127.0.0.1:7890)" });
    fireEvent.click(useSystemBtn);

    const proxyInput = screen.getByLabelText("HTTP Proxy") as HTMLInputElement;
    expect(proxyInput.value).toBe("http://127.0.0.1:7890");

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("Reachable (4ms)")).toBeTruthy();
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:55123/desktop/proxy/test",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ http_proxy: "http://127.0.0.1:7890" }),
      }),
    );

    fireEvent.change(proxyInput, { target: { value: "http://127.0.0.1:9999" } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("Unreachable")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("connection refused");
  });
});
