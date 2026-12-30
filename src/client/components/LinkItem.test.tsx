import { beforeAll, describe, expect, it, mock } from "bun:test";
import { useTestDom } from "../../../test/dom";

const dom = useTestDom();
let LinkItem: typeof import("./LinkItem").default;

beforeAll(async () => {
  LinkItem = (await import("./LinkItem")).default;
});

describe("LinkItem", () => {
  it("has one link, and its buttons do not follow it", async () => {
    const onDelete = mock(() => {});
    const ui = dom.render(
      <LinkItem
        title="Bread"
        url="https://example.com/bread"
        host="example.com"
        description={null}
        image="/bread.webp"
        aiSummary="How to bake"
        onDelete={onDelete}
      />,
    );
    const link = ui.getByRole("link");
    expect(link.getAttribute("href")).toBe("https://example.com/bread");
    const followed = mock(() => {});
    link.addEventListener("click", followed);

    const user = dom.userEvent.setup({ document: dom.document });
    await user.click(ui.getByRole("button", { name: "Delete Bread" }));
    await user.click(
      ui.getByRole("button", { name: "View summary for Bread" }),
    );
    const dialog = ui.getByRole("dialog", { name: "Bread" });
    await user.click(dom.within(dialog).getByText("How to bake"));
    await user.click(
      dom.within(dialog).getByRole("button", { name: "Close summary" }),
    );
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(followed).not.toHaveBeenCalled();
  });
});
