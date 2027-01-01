// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, onTestFinished, test, vi } from "vitest";
import { WorkLog } from "../src/ui/WorkLog";
import type { ChatTurn } from "../src/ui/transcript";

vi.mock("../src/ui/motion", () => ({
  animateCollapse: async () => {},
  rotateTo: async () => {},
}));

test.each(["command", "cmd"])("expands a terminal row with %s before output arrives", (key) => {
  const root = document.createElement("div");
  onTestFinished(() => act(() => render(null, root)));
  const turn: ChatTurn = {
    id: key,
    streaming: true,
    work: [
      {
        id: "t",
        type: "tool",
        kind: "terminal",
        name: "shell",
        label: "Ran command",
        args: { [key]: "echo '<test>'" },
        status: "running",
      },
    ],
  };
  act(() => render(h(WorkLog, { turn }), root));
  const button = root.querySelector<HTMLButtonElement>("button.work-row-toggle")!;
  expect(button.getAttribute("aria-expanded")).toBe("false");
  act(() => button.click());
  expect(button.getAttribute("aria-expanded")).toBe("true");
  const command = root.querySelector(".terminal-body > .terminal-cmd")!;
  expect(command.textContent).toBe("$ echo '<test>'");
  expect(command.nextElementSibling?.textContent).toBe("Running command…");
  Object.assign(turn.work[0]!, { status: "done" });
  act(() => render(h(WorkLog, { turn }), root));
  expect(root.querySelector(".terminal-output")?.textContent).toBe(
    "Command finished with no output.",
  );
  Object.assign(turn.work[0]!, { status: "done", output: "<test>" });
  act(() => render(h(WorkLog, { turn }), root));
  expect(root.querySelector(".terminal-cmd + pre.terminal-output")?.textContent).toBe("<test>");
});

test.each([undefined, "permission denied"])(
  "shows a terminal error notice alongside the command (%s)",
  (output) => {
    const root = document.createElement("div");
    onTestFinished(() => act(() => render(null, root)));
    const turn: ChatTurn = {
      id: "terminal-error",
      work: [
        {
          id: "t",
          type: "tool",
          kind: "terminal",
          name: "shell",
          label: "Ran command",
          args: { command: "echo test" },
          status: "error",
          output,
        },
      ],
    };
    act(() => render(h(WorkLog, { turn }), root));
    expect(root.querySelector(".terminal-cmd")?.textContent).toBe("$ echo test");
    expect(root.querySelector(".terminal-body .error-notice[role=alert]")?.textContent).toContain(
      output ?? "The tool failed without an error message.",
    );
    expect(root.querySelector(".terminal-output")).toBeNull();
  },
);

test("shows an OpenCode edit preview using oldString and newString", async () => {
  const root = document.createElement("div");
  const mount = vi.fn();
  window.pungoeAiDiffViewRuntime = { mount };
  onTestFinished(() => {
    act(() => render(null, root));
    delete window.pungoeAiDiffViewRuntime;
  });
  const turn: ChatTurn = {
    id: "edit-preview",
    work: [
      {
        id: "edit",
        type: "tool",
        kind: "change",
        name: "edit",
        label: "Edited file",
        args: { filePath: "file.txt", oldString: "old text", newString: "new text" },
        status: "done",
      },
    ],
  };
  act(() => render(h(WorkLog, { turn }), root));
  await act(async () => root.querySelector<HTMLButtonElement>("button.work-row-toggle")!.click());
  expect(root.querySelector(".change-card")?.textContent).toContain("Edit preview");
  expect(mount).toHaveBeenCalledWith(expect.any(HTMLElement), {
    path: "file.txt",
    oldContents: "old text",
    newContents: "new text",
  });
});
