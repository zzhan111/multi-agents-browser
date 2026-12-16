// Batch 2 item 15: eval runs multi-line code with return, and says so plainly
// when a statement returns nothing.
import assert from "node:assert/strict";
import { cliText } from "./lib/helpers.mjs";

export default async function (ctx) {
  const { check, cli } = ctx;
  await check("item 15: eval runs multi-line code with return; a statement reports no return value", async () => {
    const tab = (await cli("item15", ["open", ctx.origin + "/form"])).data.tab;
    await ctx.sleep(300);
    const ev = (script) => cli("item15", ["eval", script, "--tab", tab], { allowFailure: true });
    assert.equal((await ev("const a = 1;\nconst b = 2;\nreturn a + b")).data.result, 3);
    // Declarations stay local: the same `let` twice does not clash.
    assert.equal((await ev("let x = 2; return x * 2")).data.result, 4);
    assert.equal((await ev("let x = 5; return x")).data.result, 5);
    assert.equal((await ev("await new Promise((r) => setTimeout(() => r(7), 10))")).data.result, 7);
    assert.equal((await ev("[1, 2].length")).data.result, 2, "plain expressions unchanged");
    assert.deepEqual((await ev("({ a: 1 })")).data.result, { a: 1 });

    const none = await ev("let y = 2");
    assert.equal(none.success, true);
    assert.equal(none.data.noReturnValue, true);
    assert.ok(!("result" in none.data) || none.data.result === undefined);
    const text = await cliText(ctx, "item15", ["eval", "let y = 2", "--tab", tab]);
    assert.match(text.stdout, /没有返回值|no return value/);
    assert.match(text.stdout, /<untrusted-page-content>/, "still wrapped as untrusted");

    const thrown = await ev("throw new Error('boom')");
    assert.equal(thrown.success, false);
    assert.match(thrown.error, /boom/);
    assert.equal((await ev("const = ;")).success, false, "a real syntax error is reported");
    await cli("item15", ["tab", "close", "--id", tab]);
  });
}
