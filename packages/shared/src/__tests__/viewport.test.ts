import { test } from "node:test";
import assert from "node:assert/strict";
import { DEVICE_NAMES, DEVICE_PRESETS, hasViewportSpec, resolveViewport, viewportLabel, type ViewportSpec } from "../viewport.js";
import { errorInfoProblems, type ErrorInfo } from "../errors.js";

/** The error a spec is refused with, checked against the rules for error texts. */
function refusal(spec: ViewportSpec): Error & ErrorInfo {
  try {
    resolveViewport(spec);
  } catch (err) {
    const info = err as Error & ErrorInfo;
    assert.deepEqual(errorInfoProblems({ error: info.message, hint: info.hint, action: info.action }), []);
    return info;
  }
  throw new Error(`accepted ${JSON.stringify(spec)}`);
}

test("a size stands for itself: ratio 1, no mobile, no touch, the browser's own user agent", () => {
  assert.deepEqual(resolveViewport({ size: "390x844" }), { width: 390, height: 844, dpr: 1, mobile: false, touch: false });
  assert.deepEqual(resolveViewport({ size: " 390 X 844 ", dpr: 3, mobile: true, touch: true }), { width: 390, height: 844, dpr: 3, mobile: true, touch: true });
  assert.deepEqual(resolveViewport({ size: "1280×800", dpr: 1.5, mobile: false }), { width: 1280, height: 800, dpr: 1.5, mobile: false, touch: false });
});

test("a preset brings its size, ratio, touch and user agent; asking for mobile or touch on top changes nothing", () => {
  const phone = resolveViewport({ device: "iphone-15" });
  assert.deepEqual([phone.width, phone.height, phone.dpr, phone.mobile, phone.touch, phone.platform], [393, 852, 3, true, true, "iPhone"]);
  assert.match(phone.userAgent!, /iPhone; CPU iPhone OS/);
  assert.equal("label" in phone, false);
  assert.deepEqual(resolveViewport({ device: "iPhone-15 ", mobile: true, touch: true }), phone);
});

test("every preset is complete, and only Android ones send client hints", () => {
  assert.equal(DEVICE_NAMES.length, 8);
  for (const name of DEVICE_NAMES) {
    const p = DEVICE_PRESETS[name];
    assert.equal(p.device, name);
    assert.ok(p.label && p.userAgent && p.platform && p.mobile && p.touch, name);
    assert.ok(p.width < p.height, `${name} is portrait`);
    assert.equal(!!p.userAgentMetadata, /Android/.test(p.userAgent), name);
    if (p.userAgentMetadata) assert.ok(p.userAgent.includes(p.userAgentMetadata.model), name);
  }
});

test("an unknown preset is refused with every name there is; Object.prototype names are not presets", () => {
  for (const device of ["iphone-99", "constructor", ""]) {
    const err = refusal({ device });
    assert.equal(err.code, "unknown_device");
    for (const name of DEVICE_NAMES) {
      assert.ok(err.message.includes(name), `${name} in error`);
      assert.ok(err.hint!.includes(name), `${name} in hint`);
    }
    assert.equal(err.action, "ma-browser viewport devices");
  }
});

test("specs that cannot be meant are refused", () => {
  for (const size of ["390", "390x", "x844", "390x844x2", "-390x844", "390.5x844", "49x844", "390x10001", "0x0", "phone", ""]) {
    assert.match(refusal({ size }).message, /Invalid viewport size/, size);
  }
  for (const dpr of [0, -1, 11, Number.NaN, Number.POSITIVE_INFINITY, "three" as unknown as number]) {
    assert.match(refusal({ size: "390x844", dpr }).message, /Invalid device pixel ratio/, String(dpr));
  }
  for (const spec of [{ size: "390x844" }, { dpr: 2 }, { mobile: false }, { touch: false }]) {
    assert.match(refusal({ device: "pixel-8", ...spec }).message, /was combined with/, JSON.stringify(spec));
  }
  assert.match(refusal({}).message, /Missing viewport size/);
  assert.match(refusal({ mobile: true }).message, /Missing viewport size/);
});

test("a spec with nothing in it asks for nothing", () => {
  for (const spec of [undefined, {}, { mobile: false, touch: false }, { size: undefined }]) assert.equal(hasViewportSpec(spec), false);
  for (const spec of [{ size: "" }, { mobile: true }, { dpr: 2 }, { device: "ipad-mini" }]) assert.equal(hasViewportSpec(spec), true);
});

test("viewportLabel names what differs from a plain window", () => {
  assert.equal(viewportLabel(resolveViewport({ size: "800x600" })), "800x600 @1x");
  assert.equal(viewportLabel(resolveViewport({ device: "pixel-8" })), "412x915 @2.625x mobile touch (pixel-8)");
});
