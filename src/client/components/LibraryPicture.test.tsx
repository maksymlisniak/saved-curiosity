import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import LibraryPicture from "./LibraryPicture";

it("is decoration, and gives phones their own small file", () => {
  const html = renderToStaticMarkup(<LibraryPicture />);
  expect(html).toContain('alt=""');
  expect(html).toMatch(/<source media="\(min-width: 641px\)"/);
  expect(html).toMatch(/<img src="[^"]*-small\.webp"/);
  expect(html).not.toMatch(/<(a|button)\b/);
});
