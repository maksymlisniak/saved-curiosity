import { beforeAll, describe, expect, it } from "bun:test";
import { useTestDom } from "../../../../test/dom";
import { librarySamples, searchSamples } from "./samples";

const dom = useTestDom();
let SampleLibrary: typeof import("./SampleLibrary").default;

beforeAll(async () => {
  SampleLibrary = (await import("./SampleLibrary")).default;
});

const setup = () => ({
  ui: dom.render(<SampleLibrary />),
  user: dom.userEvent.setup({ document: dom.document }),
});
const ids = (query: string) =>
  searchSamples(librarySamples, query).map(({ id }) => id);

describe("sample search", () => {
  it("finds words from summaries, key points and tags", () => {
    expect(ids("copper")).toEqual(["record"]);
    expect(ids("rubies")).toEqual(["watch"]);
    expect(ids("productivity")).toEqual(["schedule"]);
  });

  it("matches the start of a word and requires every word", () => {
    expect(ids("BAK")).toEqual(["bread"]);
    expect(ids("read")).toEqual([]);
    expect(ids("gold nasa")).toEqual(["record"]);
    expect(ids("gold bread")).toEqual([]);
  });

  it("shows everything for a blank search and nothing for symbols only", () => {
    expect(ids("  ")).toHaveLength(librarySamples.length);
    expect(ids("!!")).toEqual([]);
  });
});

describe("SampleLibrary", () => {
  it("links every title to its page and offers no Delete", () => {
    const { ui } = setup();
    for (const { title, url } of librarySamples)
      expect(ui.getByRole("link", { name: title }).getAttribute("href")).toBe(
        url,
      );
    expect(ui.queryByRole("button", { name: /^Delete/ })).toBeNull();
    expect(ui.queryByText(/AI summary/)).toBeNull();
  });

  it("filters while typing and recovers from no results", async () => {
    const { ui, user } = setup();
    const input = ui.getByRole("searchbox");
    await user.type(input, "fridge");
    expect(ui.getAllByRole("link")).toHaveLength(1);
    expect(ui.getByRole("status").textContent).toBe(
      "1 of 4 sample pages found.",
    );
    await user.type(input, "zzz");
    expect(ui.queryAllByRole("link")).toHaveLength(0);
    expect(ui.getByText(/None of the sample pages mention/)).toBeTruthy();
    await user.click(ui.getByRole("button", { name: "Show all four" }));
    expect(dom.document.activeElement === input).toBe(true);
    expect(ui.getAllByRole("link")).toHaveLength(4);
  });

  it("each suggestion finds a page whose title does not contain it", async () => {
    const { ui, user } = setup();
    for (const word of ["meeting", "copper", "fridge"]) {
      await user.click(ui.getByRole("button", { name: word }));
      const [link, ...others] = ui.getAllByRole("link");
      expect(others).toHaveLength(0);
      expect(link.textContent?.toLowerCase()).not.toContain(word);
    }
  });

  it("opens and closes the summary", async () => {
    const { ui, user } = setup();
    const { title, keyPoints } = librarySamples[1];
    await user.click(
      ui.getByRole("button", { name: `View summary for ${title}` }),
    );
    const dialog = ui.getByRole("dialog", { name: title });
    expect(dom.within(dialog).getByText(keyPoints[0])).toBeTruthy();
    expect(dom.within(dialog).getByText(/Example summary/)).toBeTruthy();
    await user.click(
      dom.within(dialog).getByRole("button", { name: "Close summary" }),
    );
    expect(ui.queryByRole("dialog", { name: title })).toBeNull();
  });
});
