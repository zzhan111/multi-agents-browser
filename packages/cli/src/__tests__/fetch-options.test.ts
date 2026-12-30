import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorInfoOf, errorInfoProblems } from "@ma-browser/shared";
import { resolveFetchOptions } from "../commands/fetch.js";

const SPECIAL_JSON = '{"q":"a&b|c>d e<f"}';

test("fetch --body-file and --headers-file read files verbatim, strip UTF-8 BOM, and preserve Windows metacharacters (#63)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-fetch-opts-"));
  try {
    const bodyPath = join(dir, "body.json");
    const headersPath = join(dir, "headers.json");
    writeFileSync(bodyPath, `\uFEFF${SPECIAL_JSON}`, "utf8");
    writeFileSync(headersPath, `\uFEFF{"Content-Type":"application/json","X-Test":"a&b|c>d e<f"}`, "utf8");

    const resolved = await resolveFetchOptions({ bodyFile: bodyPath, headersFile: headersPath });
    assert.equal(resolved.body, SPECIAL_JSON);
    assert.equal(resolved.headers, '{"Content-Type":"application/json","X-Test":"a&b|c>d e<f"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetch --body-file - and --headers-file - read from stdin and strip UTF-8 BOM (#63)", async () => {
  const fromBody = await resolveFetchOptions({ bodyFile: "-" }, async () => `\uFEFF${SPECIAL_JSON}`);
  assert.equal(fromBody.body, SPECIAL_JSON);

  const fromHeaders = await resolveFetchOptions(
    { headersFile: "-" },
    async () => '\uFEFF{"X-Origin":"stdin","X-Chars":"a&b|c>d e<f"}',
  );
  assert.equal(fromHeaders.headers, '{"X-Origin":"stdin","X-Chars":"a&b|c>d e<f"}');
});

test("fetch file/stdin options reject conflicts, missing files, and invalid JSON headers with clean error hints (#63)", async () => {
  const cases = [
    () => resolveFetchOptions({ body: "{}", bodyFile: "x.json" }),
    () => resolveFetchOptions({ headers: "{}", headersFile: "h.json" }),
    () => resolveFetchOptions({ bodyFile: "-", headersFile: "-" }),
    () => resolveFetchOptions({ bodyFile: join(tmpdir(), `missing-${Date.now()}.json`) }),
    () => resolveFetchOptions({ headersFile: "-" }, async () => "not-json"),
    () => resolveFetchOptions({ headersFile: "-" }, async () => '["array-not-object"]'),
  ];
  for (const run of cases) {
    let caught: unknown;
    try {
      await run();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "expected rejection");
    const info = errorInfoOf(caught);
    assert.deepEqual(errorInfoProblems(info), [], JSON.stringify(info));
  }
});
