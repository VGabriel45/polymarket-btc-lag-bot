import { test } from "node:test";
import assert from "node:assert/strict";
import { within } from "../src/lag/deadline.js";

test("within: a hung promise rejects at the deadline; a quick one passes through", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hung = within(new Promise(() => {}), 1_000, "resolve x");
  t.mock.timers.tick(1_000);
  await assert.rejects(hung, /resolve x timed out after 1000ms/);
  assert.equal(await within(Promise.resolve(7), 1_000, "y"), 7);
});
