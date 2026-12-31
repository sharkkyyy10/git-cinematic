// Listen to the history: every time step is a note. Pitch rises with how much code changed, bug fixes
// add a percussive hit, and each era plays in its own scale (a fix wave is minor and low, an expansion
// bright and high). The score is computed once per city; WebAudio only performs it.

import type { City } from "@git-cinematic/core/format";
import type { App } from "./app.js";

/** Semitone offsets of the scale each era kind plays in: steady, expansion, fix wave, cleanup. */
export const ERA_SCALES: readonly (readonly number[])[] = [
  [0, 2, 4, 7, 9, 12, 14, 16], // major pentatonic
  [0, 4, 7, 11, 12, 16, 19, 23], // bright major seventh arpeggio
  [0, 3, 5, 7, 10, 12, 15, 17], // minor pentatonic
  [0, 2, 5, 7, 9, 12, 14, 17], // suspended, open
];
/** Root note per era kind, as a MIDI number. */
export const ERA_ROOTS = [57, 62, 48, 55];

export interface Note {
  bucket: number;
  /** MIDI note of the melody, or -1 for a rest when nothing changed. */
  midi: number;
  /** 0..1: how loud the melody note is. */
  velocity: number;
  /** 0..1: strength of the fix hit, 0 for none. */
  hit: number;
  /** Era kind playing at this step. */
  kind: number;
}

/** Turn a city into one note per time step. Pure and deterministic. */
export function composeScore(city: City): Note[] {
  const F = city.files.length;
  const B = city.bucketStart.length;
  const h = city.history;
  const change = new Float64Array(B);
  const fixes = new Float64Array(B);
  for (let i = 0; i < F; i++) {
    let prevLoc = 0;
    let prevHeat = 0;
    for (let b = 0; b < B; b++) {
      const loc = h[(i * B + b) * 2] ?? 0;
      const heat = h[(i * B + b) * 2 + 1] ?? 0;
      change[b] = (change[b] ?? 0) + Math.abs(loc - prevLoc);
      if (heat > prevHeat) fixes[b] = (fixes[b] ?? 0) + (heat - prevHeat) / 65535;
      prevLoc = loc;
      prevHeat = heat;
    }
  }
  const maxLog = Math.max(1e-9, ...Array.from(change, (c) => Math.log1p(c)));
  const maxFix = Math.max(1e-9, ...fixes);
  const kindAt = new Array<number>(B).fill(0);
  for (const e of city.eras) for (let b = e.startBucket; b <= e.endBucket && b < B; b++) kindAt[b] = e.kind;

  const notes: Note[] = [];
  for (let b = 0; b < B; b++) {
    const kind = kindAt[b] ?? 0;
    const scale = ERA_SCALES[kind] ?? (ERA_SCALES[0] as number[]);
    const g = Math.log1p(change[b] ?? 0) / maxLog;
    const step = Math.min(scale.length - 1, Math.floor(g * scale.length));
    notes.push({
      bucket: b,
      midi: (change[b] ?? 0) > 0 ? (ERA_ROOTS[kind] ?? 57) + (scale[step] ?? 0) : -1,
      velocity: 0.25 + 0.75 * g,
      hit: Math.sqrt((fixes[b] ?? 0) / maxFix),
      kind,
    });
  }
  return notes;
}

/** Steps the timeline may jump in one frame and still count as playing forward. */
const MAX_SKIP = 4;

export const midiToHz = (m: number) => 440 * 2 ** ((m - 69) / 12);

/** Plays the score in step with the timeline. Audio starts only after a click (browser autoplay rules). */
export class Sonifier {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private recordTap: MediaStreamAudioDestinationNode | null = null;
  private noise: AudioBuffer | null = null;
  private score: Note[] = [];
  private last = -1;
  on = false;

  constructor(private readonly app: App) {
    app.onCity((a) => {
      this.score = a.city ? composeScore(a.city) : [];
      this.last = -1;
    });
    app.frameListeners.push(() => this.tick());
  }

  /** Turn sound on or off; returns the new state. */
  async toggle(): Promise<boolean> {
    if (this.on) {
      this.on = false;
      await this.ctx?.suspend();
      return false;
    }
    if (!this.ctx) this.setup();
    await this.ctx?.resume();
    this.on = this.ctx !== null;
    this.last = -1;
    return this.on;
  }

  /** The audio as a stream, so the recorder can put the soundtrack in the video. Null when off. */
  stream(): MediaStream | null {
    return this.on && this.recordTap ? this.recordTap.stream : null;
  }

  private setup(): void {
    const Ctor =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const comp = ctx.createDynamicsCompressor();
    const master = ctx.createGain();
    master.gain.value = 0.22;
    // A short feedback delay gives the notes a sense of space.
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0.27;
    const feedback = ctx.createGain();
    feedback.gain.value = 0.32;
    master.connect(comp);
    master.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(comp);
    comp.connect(ctx.destination);
    this.recordTap = ctx.createMediaStreamDestination();
    comp.connect(this.recordTap);
    const noise = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.4), ctx.sampleRate);
    const data = noise.getChannelData(0);
    let seed = 7;
    for (let i = 0; i < data.length; i++) {
      seed = (seed * 16807) % 2147483647;
      data[i] = (seed / 2147483647) * 2 - 1;
    }
    this.ctx = ctx;
    this.master = master;
    this.noise = noise;
  }

  private tick(): void {
    const tl = this.app.timeline;
    if (!this.on || !tl || !this.ctx) return;
    const b = Math.floor(tl.time + 1e-6);
    if (b === this.last) return;
    // Play while moving forward; scrubbing and jumps stay silent. A slow frame or a fast speed can skip
    // a step or two, and Play restarts from 0, so both still sound instead of going quiet.
    const forward = (b > this.last && b - this.last <= MAX_SKIP) || (b === 0 && this.last === tl.last);
    this.last = b;
    if (forward && tl.playing) this.play(this.score[b]);
  }

  private play(n: Note | undefined): void {
    const ctx = this.ctx;
    const out = this.master;
    if (!n || !ctx || !out) return;
    const t = ctx.currentTime + 0.01;
    if (n.midi >= 0) {
      for (const [type, detune, level] of [
        ["triangle", 0, 1],
        ["sine", 1200, 0.25],
      ] as const) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = type;
        osc.frequency.value = midiToHz(n.midi);
        osc.detune.value = detune;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.5 * n.velocity * level, t + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
        osc.connect(g).connect(out);
        osc.start(t);
        osc.stop(t + 1);
      }
    }
    if (n.hit > 0.05 && this.noise) {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 900 + 1800 * n.hit;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.9 * n.hit, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
      src.connect(bp).connect(g).connect(out);
      src.start(t);
      // A low thump under strong fix bursts.
      const thump = ctx.createOscillator();
      const tg = ctx.createGain();
      thump.frequency.setValueAtTime(110, t);
      thump.frequency.exponentialRampToValueAtTime(45, t + 0.2);
      tg.gain.setValueAtTime(0.7 * n.hit, t);
      tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      thump.connect(tg).connect(out);
      thump.start(t);
      thump.stop(t + 0.3);
    }
  }
}
