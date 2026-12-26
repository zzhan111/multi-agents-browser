// What the user looks at, recorded around each command: the browser's active
// tab, and with E2E_HEADED=1 the focused window.
import { assert } from "./e2e-batch4.mjs";

/** Run the usual commands on `tab`; after each one, the foreground must still be `front`. */
export async function everydayCommands(h, s, tab, front, { evalToo = false } = {}) {
  const focus = h.focused();
  const done = [];
  const step = async (name, run) => {
    const r = await run();
    assert.equal(await h.spy.active(), front, `${s.name} ${name}: the active tab is the one the user chose`);
    assert.equal(h.focused(), focus, `${s.name} ${name}: the focused window did not change`);
    done.push(name);
    return r;
  };
  const targetId = await h.targetOf(tab);
  await step("snapshot", () => s.call("snapshot", { tab }));
  await step("click", () => s.call("click", { tab, selector: "#corner", name: "Corner" }));
  await step("fill", () => s.call("fill", { tab, selector: "#name", name: "Name", text: "hello" }));
  await step("press", () => s.call("press", { tab, key: "Backspace" }));
  assert.equal(await h.spy.evalIn(targetId, "document.querySelector('#name').value"), "hell", "fill and press really worked");
  await h.spy.evalIn(targetId, "scrollTo(0, 0)");
  const at = [];
  for (let i = 1; i <= 3; i++) {
    await step(`scroll ${i}`, () => s.call("scroll", { tab, direction: "down", pixels: 400 }));
    at.push(await h.spy.evalIn(targetId, "Math.round(scrollY)"));
  }
  assert.deepEqual(at, [400, 800, 1200], "each scroll has arrived");
  const shot = await step("screenshot", () => s.shot(tab));
  await step("wait", () => s.call("wait", { tab, ms: 300 }));
  if (evalToo) await step("eval", () => s.call("eval", { tab, script: "document.title" }));
  return { done, scrollY: at, shotMs: shot.ms };
}
