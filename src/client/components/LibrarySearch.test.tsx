import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { useState } from "react";
import { useTestDom } from "../../../test/dom";

const dom = useTestDom();
let LibrarySearch: typeof import("./LibrarySearch").default;

beforeAll(async () => {
  LibrarySearch = (await import("./LibrarySearch")).default;
});

let extra: Element | undefined;
afterEach(() => {
  extra?.remove();
  extra = undefined;
  Reflect.deleteProperty(navigator, "userAgent");
});

const setup = (userAgent = "Macintosh; Intel Mac OS X") => {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: userAgent,
  });
  const Search = () => {
    const [value, setValue] = useState("");
    return <LibrarySearch value={value} onChange={setValue} />;
  };
  const ui = dom.render(<Search />);
  const input = ui.getByRole("searchbox") as HTMLInputElement;
  return { ui, input };
};
/** Returns whether the search took the key press from the browser. */
const press = (init: KeyboardEventInit) =>
  !dom.fireEvent.keyDown(dom.document.body, init);
const focused = (input: Element) => dom.document.activeElement === input;
const open = (tag: string, attributes: Record<string, string>) => {
  extra = dom.document.createElement(tag);
  for (const [name, value] of Object.entries(attributes))
    extra.setAttribute(name, value);
  dom.document.body.append(extra);
};

describe("library search shortcut", () => {
  it("focuses the field and selects its text with Cmd+K on a Mac", () => {
    const { ui, input } = setup();
    expect(input.getAttribute("aria-keyshortcuts")).toBe("Meta+K");
    expect(ui.getByText("⌘K")).toBeTruthy();
    dom.fireEvent.change(input, { target: { value: "bread" } });
    expect(ui.queryByText("⌘K")).toBeNull();
    expect(press({ key: "k", metaKey: true })).toBe(true);
    expect(focused(input)).toBe(true);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
  });

  it("uses Ctrl+K elsewhere", () => {
    const { ui, input } = setup("Windows NT 10.0");
    expect(input.getAttribute("aria-keyshortcuts")).toBe("Control+K");
    expect(ui.getByText("Ctrl K")).toBeTruthy();
    expect(press({ key: "k", metaKey: true })).toBe(false);
    expect(press({ key: "k", ctrlKey: true })).toBe(true);
    expect(focused(input)).toBe(true);
  });

  it("works on a non-Latin keyboard layout", () => {
    const { input } = setup();
    expect(press({ key: "л", code: "KeyK", metaKey: true })).toBe(true);
    expect(focused(input)).toBe(true);
  });

  it("ignores other combinations", () => {
    const { input } = setup();
    for (const init of [
      { key: "k" },
      { key: "k", ctrlKey: true },
      { key: "k", metaKey: true, shiftKey: true },
      { key: "k", metaKey: true, altKey: true },
      { key: "k", metaKey: true, ctrlKey: true },
      { key: "j", metaKey: true },
    ])
      expect(press(init)).toBe(false);
    expect(focused(input)).toBe(false);
  });

  it("does nothing while a dialog or Clerk's account window is open", () => {
    const { input } = setup();
    open("dialog", { open: "" });
    expect(press({ key: "k", metaKey: true })).toBe(false);
    extra?.remove();
    open("div", { role: "dialog" });
    expect(press({ key: "k", metaKey: true })).toBe(false);
    expect(focused(input)).toBe(false);
    extra?.remove();
    open("dialog", {});
    expect(press({ key: "k", metaKey: true })).toBe(true);
  });

  it("stops listening when the library closes", () => {
    const { ui } = setup();
    ui.unmount();
    expect(press({ key: "k", metaKey: true })).toBe(false);
  });
});
