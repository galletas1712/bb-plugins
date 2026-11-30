// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { ExplainersPanel, ExplainerOpener } from "./explainer-ui";
import { disposeExplainerFrames } from "./explainer-frames";

const app = await loadPluginApp(() => import("./app"));
const first = {
  recordId: "handoff",
  name: "overview.html",
  title: "How request handoff works",
  addedAt: "2026-10-01T00:00:00.000Z",
};
const second = {
  ...first,
  name: "workers.html",
  title: "Why workers reconnect",
};
const props = { threadId: "thread-one", environment: null };
const saved = {
  html: '<h1 style="color:var(--foreground)">Handoff</h1><script>window.count=1</script>',
  sha256: "a".repeat(64),
};
const ref = { recordId: first.recordId, name: first.name };
const target = { ...ref, title: first.title };

beforeEach(() => {
  localStorage.clear();
  window.matchMedia = vi.fn(
    () =>
      ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }) as unknown as MediaQueryList,
  );
  document.documentElement.style.setProperty(
    "--foreground",
    "rgb(230, 230, 230)",
  );
  document.documentElement.style.setProperty("--timeline-accent", "cyan");
  document.documentElement.style.setProperty("--success", "green");
  document.documentElement.style.setProperty("--text-sm", "0.8125rem");
  document.documentElement.style.fontSize = "16px";
});
afterEach(() => {
  cleanup();
  disposeExplainerFrames("test-plugin");
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("style");
  vi.restoreAllMocks();
});

it("registers only a thread destination and compact opener", () => {
  expect(app.tabs).toHaveLength(1);
  expect(app.tabs[0]).toMatchObject({
    id: "explainers",
    context: { kind: "thread" },
    availability: "fixed",
  });
  expect(app.messageDirectives.map((directive) => directive.id)).toEqual([
    "explainer",
  ]);
  expect(app.threadInfoSections).toEqual([]);
  expect(app.threadRowMetadata).toEqual([]);
  expect(app.navPanels).toHaveLength(1);
});

it("switches short titles with a dropdown and keeps opened readers connected", async () => {
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: {
      listThreadExplainers: () => [first, second],
      readExplainer: () => saved,
    },
  });
  await slot.findByRole("combobox", { name: "Explainer" });
  const frame = (await screen.findByTitle(first.title)) as HTMLIFrameElement;
  expect(frame.srcdoc).toContain("--foreground:rgb(230, 230, 230)");
  expect(frame.srcdoc).toContain("--brand:cyan");
  expect(frame.srcdoc).toContain("--font-size:13px");
  expect(frame.srcdoc).toContain("--chart-2:#0d9488");
  await act(async () => {
    document.documentElement.style.colorScheme = "dark";
  });
  await waitFor(() => expect(frame.srcdoc).toContain("--chart-2:#2dd4bf"));
  expect(frame.srcdoc).toContain("<script>window.count=1</script>");
  // Fragment links must resolve inside the document, not against BB's page.
  expect(frame.srcdoc).toContain('<head><base href="about:srcdoc">');
  expect(frame.srcdoc).toContain('link.target = "_blank"');
  expect(frame.getAttribute("sandbox")).toBe(
    "allow-scripts allow-popups allow-popups-to-escape-sandbox",
  );
  expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  fireEvent.change(slot.getByRole("combobox"), {
    target: { value: JSON.stringify([second.recordId, second.name]) },
  });
  await screen.findByTitle(second.title);
  expect(frame.isConnected).toBe(true);
  expect(frame.style.display).toBe("none");
  expect(slot.queryByRole("textbox")).toBeNull();
  expect(
    slot.queryByText(/Add from Knowledge|Remove|Saved|overview.html/),
  ).toBeNull();
});

it("leaves the reader intact on unrelated refreshes and loads new saved bytes", async () => {
  const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
  let savedDocument = saved;
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: {
      listThreadExplainers: () => [first],
      readExplainer: () => savedDocument,
    },
  });
  await slot.findByRole("combobox", { name: "Explainer" });
  const frame = (await screen.findByTitle(first.title)) as HTMLIFrameElement;
  const original = frame.srcdoc;
  const parses = parse.mock.calls.length;
  await act(async () => {
    document.documentElement.style.setProperty("--panel-width", "420px");
    document.documentElement.setAttribute("data-layout", "changed");
  });
  expect(parse).toHaveBeenCalledTimes(parses);
  await slot.behavior.emitRealtime("changed", {});
  expect(screen.getByTitle(first.title)).toBe(frame);
  expect(frame.srcdoc).toBe(original);
  expect(parse).toHaveBeenCalledTimes(parses);
  savedDocument = {
    ...saved,
    html: "<h1>Updated handoff</h1>",
    sha256: "b".repeat(64),
  };
  await slot.behavior.emitRealtime("changed", {});
  await waitFor(() => expect(frame.srcdoc).toContain("Updated handoff"));
});

it("keeps BB's chosen scheme when saved HTML declares automatic colors", async () => {
  document.documentElement.style.colorScheme = "dark";
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: {
      listThreadExplainers: () => [first],
      readExplainer: () => ({
        ...saved,
        html: "<style>:root{color-scheme:light dark}</style><h1>Handoff</h1>",
      }),
    },
  });
  await slot.findByRole("combobox", { name: "Explainer" });
  const frame = (await screen.findByTitle(first.title)) as HTMLIFrameElement;
  const content = frame.contentDocument!;
  content.open();
  content.write(frame.srcdoc);
  content.close();
  expect(
    frame.contentWindow!.getComputedStyle(content.documentElement).colorScheme,
  ).toBe("dark");
});

it("opens a fixed-tab target and clears it when selecting another explainer", async () => {
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: {
      listThreadExplainers: () => [first, second],
      readExplainer: () => saved,
      attachThreadExplainer: () => first,
    },
    experimental_fixedTabTarget: { tabId: "explainers", target },
  });
  await screen.findByTitle(first.title);
  expect(slot.inspection.rpcCalls).toContainEqual({
    method: "attachThreadExplainer",
    input: { threadId: "thread-one", ...target },
  });
  fireEvent.change(slot.getByRole("combobox"), {
    target: { value: JSON.stringify([second.recordId, second.name]) },
  });
  await screen.findByTitle(second.title);
  await slot.behavior.emitRealtime("changed", {});
  expect((slot.getByRole("combobox") as HTMLSelectElement).value).toBe(
    JSON.stringify([second.recordId, second.name]),
  );
});

it("shows an empty state and retries local failures", async () => {
  let fail = true;
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: {
      listThreadExplainers: () => {
        if (fail) throw new Error("Temporarily unavailable");
        return [];
      },
    },
  });
  await slot.findByRole("alert");
  fail = false;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText("No explainers yet");
});

const directiveProps = {
  attributes: {
    record: first.recordId,
    artifact: first.name,
    title: first.title,
  },
  source: "::explainer{}",
  message: {
    id: "message-one",
    threadId: "actual-thread",
    turnId: null,
    projectId: "project-one",
  },
  openWorkspaceFile: null,
};

it("renders only an opener and leaves association to the receiving panel", async () => {
  const openTab = vi.fn(() => true);
  const slot = renderSlot({ component: ExplainerOpener }, directiveProps, {
    experimental_panel: { openTab },
  });
  expect(slot.container.querySelector("iframe")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: first.title }));
  await waitFor(() =>
    expect(openTab).toHaveBeenCalledWith({
      tab: expect.objectContaining({ id: "explainers" }),
      target,
    }),
  );
  expect(slot.inspection.rpcCalls).toEqual([]);
});

it("opens the source thread when an embedded chat has no registered tab", async () => {
  const slot = renderSlot({ component: ExplainerOpener }, directiveProps);
  fireEvent.click(slot.getByRole("button", { name: first.title }));
  await waitFor(() =>
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "actual-thread",
    }),
  );
  expect(slot.inspection.rpcCalls).toEqual([]);
});

it("retries failed panel attachment without opening an unlisted document", async () => {
  let fail = true;
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: {
      listThreadExplainers: () => [],
      readExplainer: () => saved,
      attachThreadExplainer: () => {
        if (fail) throw new Error("Metadata offline");
        return first;
      },
    },
    experimental_fixedTabTarget: { tabId: "explainers", target },
  });
  expect((await slot.findByRole("alert")).textContent).toBe("Metadata offline");
  expect(slot.container.querySelector("iframe")).toBeNull();
  expect(slot.inspection.navigateCalls).toEqual([]);
  fail = false;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await screen.findByTitle(first.title);
});

it("resumes each thread's selected document after its panel is remounted", async () => {
  const options = {
    rpc: {
      listThreadExplainers: () => [first, second],
      readExplainer: () => saved,
    },
  };
  let slot = renderSlot({ component: ExplainersPanel }, props, options);
  const select = await slot.findByRole("combobox");
  fireEvent.change(select, {
    target: { value: JSON.stringify([second.recordId, second.name]) },
  });
  const frame = await screen.findByTitle(second.title);
  slot.lifecycle.unmount();
  expect(frame.isConnected).toBe(true);
  const other = renderSlot(
    { component: ExplainersPanel },
    { ...props, threadId: "thread-two" },
    options,
  );
  expect(
    ((await other.findByRole("combobox")) as HTMLSelectElement).value,
  ).toBe(JSON.stringify([first.recordId, first.name]));
  other.lifecycle.unmount();
  slot = renderSlot({ component: ExplainersPanel }, props, options);
  expect(((await slot.findByRole("combobox")) as HTMLSelectElement).value).toBe(
    JSON.stringify([second.recordId, second.name]),
  );
  await waitFor(() => expect(screen.getByTitle(second.title)).toBe(frame));
});

it("ignores remembered selections for removed explainers", async () => {
  localStorage.setItem(
    "test-plugin:explainer:thread-one",
    JSON.stringify({ recordId: "deleted", name: "gone.html" }),
  );
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: { listThreadExplainers: () => [first], readExplainer: () => saved },
  });
  expect(((await slot.findByRole("combobox")) as HTMLSelectElement).value).toBe(
    JSON.stringify([first.recordId, first.name]),
  );
  await screen.findByTitle(first.title);
});

it("does not display a reader while its BB panel tab is hidden", async () => {
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    tabVisible: false,
    rpc: { listThreadExplainers: () => [first], readExplainer: () => saved },
  });
  await slot.findByRole("combobox");
  await waitFor(() =>
    expect(
      slot.inspection.rpcCalls.some((call) => call.method === "readExplainer"),
    ).toBe(true),
  );
  expect(document.querySelector("iframe")).toBeNull();
});

it("keeps the reader above a stacked panel shelf and follows it as it slides", async () => {
  let left = 400;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(left, 50, 360, 600),
  );
  const slot = renderSlot({ component: ExplainersPanel }, props, {
    rpc: { listThreadExplainers: () => [first], readExplainer: () => saved },
  });
  // BB shows the mobile panel as a fixed shelf portaled above the thread.
  Object.assign(slot.container.style, { position: "fixed", zIndex: "45" });
  const frame = (await screen.findByTitle(first.title)) as HTMLIFrameElement;
  await waitFor(() => expect(frame.style.display).toBe("block"));
  expect(frame.style.zIndex).toBe("46");
  expect(frame.style.left).toBe("400px");
  left = 0;
  await waitFor(() => expect(frame.style.left).toBe("0px"));
});
