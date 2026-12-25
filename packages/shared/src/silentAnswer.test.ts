import { expect, it } from "vite-plus/test";

import { isSilentAnswer } from "./silentAnswer.ts";

it.each([
  ["<!-- quiet -->", true],
  [" \n<!-- a -->\n<!--\nb\n--> ", true],
  ["<!-->", true],
  ["<!-- qui", false],
  ["<!-- note\n\nThe build failed", false],
  ["<!-- a --!> text", false],
  ["<!-- a --!>", true],
  ["", false],
  [" \n", false],
  ["<!-- quiet --> Done.", false],
  ["Done. <!-- quiet -->", false],
  ["<!--> Done.", false],
  ["<", false],
  ["<details>", false],
])("reads %j as silent: %s", (text, silent) => {
  expect(isSilentAnswer(text)).toBe(silent);
});

it("hides a comment from its first streamed character", () => {
  const comment = "<!-- quiet -->";
  for (let length = 1; length <= comment.length; length += 1) {
    expect(isSilentAnswer(comment.slice(0, length), true)).toBe(true);
  }
  expect(isSilentAnswer("<d", true)).toBe(false);
  expect(isSilentAnswer("", true)).toBe(false);
});
