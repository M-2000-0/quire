import { test } from "node:test";
import assert from "node:assert/strict";
import { Doc } from "../src/rga.ts";
import type { DocJSON } from "../src/rga.ts";

/** Deterministic PRNG (mulberry32). Same seed => same fuzz run, forever. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(rng: () => number, items: T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Copy through the JSON transport, the way a real peer would receive it. */
function snapshot(doc: Doc): Doc {
  return Doc.fromJSON(JSON.parse(JSON.stringify(doc.toJSON())) as DocJSON);
}

function sameBytes(a: string, b: string): boolean {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")) === 0;
}

const ALPHABET = [..."abcdefghij", " ", "é", "🚀", "\n"];
const REPLICAS = ["alpha", "bravo", "charlie", "delta", "echo"];
const SEEDS = [1, 7, 42, 1337, 2024];
const ROUNDS = 3;
const OPS_PER_ROUND = 50;

function randomOps(doc: Doc, rng: () => number, steps: number): void {
  for (let step = 0; step < steps; step++) {
    const len = doc.length;
    if (len > 0 && rng() < 0.35) {
      const index = Math.floor(rng() * len);
      const count = 1 + Math.floor(rng() * Math.min(3, len - index));
      doc.delete(index, count);
    } else {
      const index = Math.floor(rng() * (len + 1));
      const n = 1 + Math.floor(rng() * 3);
      let text = "";
      for (let k = 0; k < n; k++) text += ALPHABET[Math.floor(rng() * ALPHABET.length)];
      doc.insert(index, text);
    }
  }
}

test("fuzz: 5 replicas, random ops, random merge orders converge byte-identically", () => {
  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
    const replicas = REPLICAS.map((r) => new Doc(r));

    // Phase 1: alternating local editing and partial, random gossip.
    for (let round = 0; round < ROUNDS; round++) {
      for (const doc of replicas) randomOps(doc, rng, OPS_PER_ROUND);
      for (let g = 0; g < 6; g++) {
        const i = Math.floor(rng() * replicas.length);
        let j = Math.floor(rng() * replicas.length);
        if (i === j) j = (j + 1) % replicas.length;
        replicas[i].merge(snapshot(replicas[j]));
        replicas[j].merge(snapshot(replicas[i]));
      }
    }
    assert.ok(replicas.some((d) => d.length > 0), `seed ${seed}: fuzz produced no text`);

    // Phase 2: fold every replica state in several random orders; all must match.
    const snaps = replicas.map(snapshot);
    let baseline: string | null = null;
    for (let trial = 0; trial < 4; trial++) {
      const order = shuffle(rng, snaps);
      const acc = new Doc("acc");
      for (const s of order) acc.merge(s);
      const text = acc.text();
      if (baseline === null) baseline = text;
      assert.ok(sameBytes(text, baseline), `seed ${seed}: merge order ${trial} diverged`);

      // Idempotence: re-merging the same states, or a clone, changes nothing.
      const before = acc.text();
      const sizeBefore = acc.chars.size;
      for (const s of order) acc.merge(s);
      acc.merge(acc.clone());
      acc.merge(acc);
      assert.ok(sameBytes(acc.text(), before), `seed ${seed}: re-merge was not idempotent`);
      assert.equal(acc.chars.size, sizeBefore);

      // A JSON roundtrip of the merged state renders identically.
      assert.ok(sameBytes(snapshot(acc).text(), baseline));
    }

    // Phase 3: full pairwise propagation, random order, then every replica agrees.
    const pairs: Array<[number, number]> = [];
    for (let i = 0; i < replicas.length; i++) {
      for (let j = 0; j < replicas.length; j++) if (i !== j) pairs.push([i, j]);
    }
    for (const [i, j] of shuffle(rng, pairs)) replicas[i].merge(snapshot(replicas[j]));
    for (const doc of replicas) {
      assert.ok(sameBytes(doc.text(), baseline), `seed ${seed}: replica ${doc.replica} diverged`);
    }
  }
});

test("fuzz: concurrent same-position inserts from every replica all survive", () => {
  const rng = mulberry32(99);
  const seedDoc = new Doc("seed");
  seedDoc.insert(0, "0123456789");
  const replicas = REPLICAS.map((r) => {
    const doc = snapshot(seedDoc);
    doc.replica = r;
    return doc;
  });
  for (const doc of replicas) {
    const at = Math.floor(rng() * (doc.length + 1));
    doc.insert(at, `[${doc.replica}]`);
  }
  const acc = new Doc("acc");
  for (const doc of shuffle(rng, replicas)) acc.merge(doc);
  for (const doc of replicas) doc.merge(snapshot(acc));
  for (const doc of replicas) assert.ok(sameBytes(doc.text(), acc.text()));
  for (const doc of replicas) assert.ok(acc.text().includes(`[${doc.replica}]`));
});
