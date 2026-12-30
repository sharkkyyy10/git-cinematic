import { buildDemoCity } from "@git-cinematic/core";
import { describe, expect, it } from "vitest";
import { composeScore, ERA_ROOTS, ERA_SCALES, midiToHz } from "../src/sound.js";

describe("composeScore", () => {
  const city = buildDemoCity();
  const score = composeScore(city);

  it("has one note per time step, in range, and is deterministic", () => {
    expect(score).toHaveLength(city.bucketStart.length);
    expect(composeScore(city)).toEqual(score);
    for (const n of score) {
      expect(n.velocity).toBeGreaterThanOrEqual(0.25);
      expect(n.velocity).toBeLessThanOrEqual(1);
      expect(n.hit).toBeGreaterThanOrEqual(0);
      expect(n.hit).toBeLessThanOrEqual(1);
      if (n.midi >= 0) {
        const root = ERA_ROOTS[n.kind] as number;
        expect((ERA_SCALES[n.kind] as number[]).includes(n.midi - root)).toBe(true);
      }
    }
  });

  it("plays fix waves in their own scale and hits hardest where fixes peak", () => {
    const wave = city.eras.find((e) => e.kind === 2);
    expect(wave).toBeDefined();
    if (!wave) return;
    expect(score[wave.startBucket]?.kind).toBe(2);
    expect(Math.max(...score.map((n) => n.hit))).toBeCloseTo(1, 6);
  });

  it("tunes A4 to 440 Hz", () => {
    expect(midiToHz(69)).toBe(440);
    expect(midiToHz(81)).toBeCloseTo(880);
  });
});
