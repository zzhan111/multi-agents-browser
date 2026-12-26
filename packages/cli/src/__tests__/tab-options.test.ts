import { test } from "node:test";
import assert from "node:assert/strict";
import { newTabOptions, optionValue, tabIdLines, viewportSpec } from "../tab-options.js";

const argv = (line: string) => ["node", "ma-browser", ...line.split(" ").filter(Boolean)];

test("open's options become the request's viewport, group and front", () => {
  assert.deepEqual(newTabOptions(argv("open https://a.example --viewport 390x844 --dpr 3 --mobile --touch --group my-app --front")), {
    viewport: { size: "390x844", dpr: 3, mobile: true, touch: true }, group: "my-app", front: true,
  });
  assert.deepEqual(newTabOptions(argv("open https://a.example --device=iphone-15 --group=x")), { viewport: { device: "iphone-15" }, group: "x" });
});

test("without --group the tab goes into the project's group; without viewport options there is no viewport", () => {
  const options = newTabOptions(argv("open https://a.example"));
  assert.equal(options.groupIsDefault, true);
  assert.ok(options.group);
  assert.equal("viewport" in options, false);
  assert.equal("front" in options, false);
});

test("an option without its value is refused; a value that is no number reaches the daemon as written", () => {
  assert.throws(() => optionValue("--group", argv("open x --group")), /Option --group has no value/);
  assert.throws(() => optionValue("--device", argv("open x --device --front")), /Option --device has no value/);
  assert.equal(optionValue("--group", argv("open x")), undefined);
  assert.deepEqual(viewportSpec("390x844", argv("viewport 390x844 --dpr three")), { size: "390x844", dpr: "three" });
  assert.deepEqual(viewportSpec(undefined, argv("viewport")), {});
});

test("a new tab is named by its short ID, the one --json and --tab use", () => {
  assert.deepEqual(tabIdLines({ tab: "3ced", tabId: "3ABDCCC45326A620922D0C8977F33CED" }), ["Tab ID: 3ced"]);
  assert.deepEqual(tabIdLines(undefined), []);
});
