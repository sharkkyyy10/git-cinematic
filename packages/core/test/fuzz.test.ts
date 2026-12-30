import { describe, expect, it } from "vitest";
import { buildDemoCity } from "../src/demo.js";
import { CityFormatError, decodeCity, encodeCity } from "../src/format.js";
import { fileSignals, findings, forecast, health, renderReport } from "../src/insights.js";

/** Deterministic PRNG so a failure can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("decoder fuzzing", () => {
  const good = encodeCity(buildDemoCity());

  it("rejects or safely decodes 3,000 corrupted cities, never anything else", { timeout: 120_000 }, () => {
    const rand = rng(1234);
    let rejected = 0;
    for (let n = 0; n < 3000; n++) {
      const bytes = good.slice(0, n % 7 === 0 ? Math.floor(rand() * good.length) : good.length);
      const flips = 1 + Math.floor(rand() * 8);
      for (let k = 0; k < flips; k++) {
        // Bias towards the header and record tables, where corruption matters most.
        const at = rand() < 0.6 ? Math.floor(rand() * Math.min(bytes.length, 4096)) : Math.floor(rand() * bytes.length);
        bytes[at] = Math.floor(rand() * 256);
      }
      let city: ReturnType<typeof decodeCity>;
      try {
        city = decodeCity(bytes);
      } catch (e) {
        expect(e, `case ${n}`).toBeInstanceOf(CityFormatError);
        rejected++;
        continue;
      }
      const bad: string[] = [];
      for (const f of city.files) {
        const ok = [f.x, f.z, f.w, f.d, f.centrality].every(Number.isFinite) && f.w >= 0 && f.d >= 0;
        if (!ok) bad.push(f.path);
      }
      for (const d of city.dirs)
        if (![d.x, d.z, d.w, d.d].every(Number.isFinite) || d.w < 0 || d.d < 0) bad.push(d.path);
      expect(bad, `case ${n}: non-finite or negative geometry`).toEqual([]);
      // Everything downstream must cope with whatever decoded (sampled: it is the slow part).
      if (n % 60 !== 0) continue;
      const s = fileSignals(city);
      expect(health(city, s).score).toBeGreaterThanOrEqual(0);
      findings(city, s);
      forecast(city);
      renderReport(city);
    }
    expect(rejected).toBeGreaterThan(100);
  });
});

describe("crafted geometry", () => {
  it.each([
    ["NaN x", 0, Number.NaN],
    ["infinite width", 8, Number.POSITIVE_INFINITY],
    ["negative depth", 12, -5],
    ["far away", 4, 1e9],
  ])("rejects a file with %s", (_name, offset, value) => {
    const bytes = encodeCity(buildDemoCity());
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The first file record starts right after the bucket table: find it via a known-good decode.
    const city = decodeCity(bytes);
    const fileTable = findFloat(v, city.files[0]?.x ?? 0, city.files[0]?.z ?? 0);
    v.setFloat32(fileTable + offset, value, true);
    expect(() => decodeCity(bytes)).toThrow(/invalid geometry/);
  });
});

/** Offset of the first place two consecutive float32s equal (x, z). */
function findFloat(v: DataView, x: number, z: number): number {
  for (let o = 0; o + 8 <= v.byteLength; o += 4) {
    if (v.getFloat32(o, true) === Math.fround(x) && v.getFloat32(o + 4, true) === Math.fround(z)) return o;
  }
  throw new Error("first file record not found");
}
