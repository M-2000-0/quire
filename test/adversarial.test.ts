import { test } from "node:test";
import assert from "node:assert/strict";
import { Doc } from "../src/rga.ts";
import type { DocJSON } from "../src/rga.ts";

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

function snapshot(doc: Doc): Doc {
  return Doc.fromJSON(JSON.parse(JSON.stringify(doc.toJSON())) as DocJSON);
}

function sameBytes(a: string, b: string): boolean {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")) === 0;
}

const ALPHABET = [..."abcXYZ0123", " ", "é", "🙂"];

function randomOps(doc: Doc, rng: () => number, steps: number): void {
  for (let step = 0; step < steps; step++) {
    const len = doc.length;
    if (len > 0 && rng() < 0.35) {
      const index = Math.floor(rng() * len);
      const count = 1 + Math.floor(rng() * Math.min(4, len - index));
      doc.delete(index, count);
    } else {
      const index = Math.floor(rng() * (len + 1));
      const n = 1 + Math.floor(rng() * 4);
      let text = "";
      for (let k = 0; k < n; k++) text += ALPHABET[Math.floor(rng() * ALPHABET.length)];
      doc.insert(index, text);
    }
  }
}

test("merge algebra holds on random states (commutative/associative/idempotent)", () => {
  for (let seed = 1; seed <= 20; seed++) {
    const rng = mulberry32(seed);
    const base = new Doc("base");
    randomOps(base, rng, 30);
    const a = snapshot(base); a.replica = "a"; randomOps(a, rng, 20);
    const b = snapshot(base); b.replica = "b"; randomOps(b, rng, 20);
    const c = snapshot(base); c.replica = "c"; randomOps(c, rng, 20);

    const ab = snapshot(a); ab.merge(snapshot(b));
    const ba = snapshot(b); ba.merge(snapshot(a));
    assert.ok(sameBytes(ab.text(), ba.text()), `commutative seed ${seed}`);

    const left = snapshot(a); left.merge(snapshot(b)); left.merge(snapshot(c));
    const right = snapshot(b); right.merge(snapshot(c)); const right2 = snapshot(a); right2.merge(snapshot(right));
    assert.ok(sameBytes(left.text(), right2.text()), `associative seed ${seed}`);

    const once = snapshot(a); once.merge(snapshot(b));
    const twice = snapshot(once); twice.merge(snapshot(a)); twice.merge(snapshot(b)); twice.merge(snapshot(once));
    assert.ok(sameBytes(once.text(), twice.text()), `idempotent seed ${seed}`);
    assert.equal(twice.chars.size, once.chars.size, `idempotent size seed ${seed}`);
  }
});

test("SEC convergence under duplicated/delayed/out-of-order delivery", () => {
  for (let seed = 100; seed < 110; seed++) {
    const rng = mulberry32(seed);
    const replicas = ["r1", "r2", "r3", "r4"].map((id) => new Doc(id));
    const inbox: Array<{ to: number; msg: DocJSON }> = [];

    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < replicas.length; i++) {
        randomOps(replicas[i], rng, 15);
        // broadcast snapshot to random peers, with duplicates
        for (let j = 0; j < replicas.length; j++) {
          if (i === j) continue;
          if (rng() < 0.7) inbox.push({ to: j, msg: JSON.parse(JSON.stringify(replicas[i].toJSON())) as DocJSON });
          if (rng() < 0.2) inbox.push({ to: j, msg: JSON.parse(JSON.stringify(replicas[i].toJSON())) as DocJSON }); // duplicate
        }
      }
      // deliver in random order, dropping some messages
      for (const m of shuffle(rng, inbox.splice(0, inbox.length))) {
        if (rng() < 0.1) continue; // drop
        replicas[m.to].merge(Doc.fromJSON(m.msg));
      }
    }

    // eventual delivery: everyone merges everyone
    for (let i = 0; i < replicas.length; i++) {
      for (let j = 0; j < replicas.length; j++) {
        if (i !== j) replicas[i].merge(snapshot(replicas[j]));
      }
    }
    const baseline = replicas[0].text();
    for (const r of replicas) assert.ok(sameBytes(r.text(), baseline), `seed ${seed} replica ${r.replica}`);
  }
});

test("delete-before-insert / out-of-order causality does not resurrect", () => {
  for (let seed = 200; seed < 210; seed++) {
    const rng = mulberry32(seed);
    const base = new Doc("base");
    base.insert(0, "hello world");

    const a = snapshot(base); a.replica = "a";
    const b = snapshot(base); b.replica = "b";

    // A deletes a visible char.
    const delIndex = Math.floor(rng() * a.length);
    a.delete(delIndex, 1);
    // B inserts after that same anchor position (concurrent, unaware of delete).
    b.insert(delIndex + 1, `X${seed}`);

    // Deliver delete's effect to b and b's insert to a in different orders.
    const ab = snapshot(a); ab.merge(snapshot(b));
    const ba = snapshot(b); ba.merge(snapshot(a));

    assert.ok(sameBytes(ab.text(), ba.text()), `seed ${seed}`);
    // Deleted char must not reappear; inserted text must survive.
    assert.ok(ab.text().includes(`X${seed}`));
    // Re-merge/idempotence
    ab.merge(snapshot(b)); ab.merge(snapshot(a)); ab.merge(snapshot(ab));
    assert.ok(sameBytes(ab.text(), ba.text()));
  }
});

test("concurrent inserts at same position are deterministic across delivery orders", () => {
  const base = new Doc("seed");
  base.insert(0, "abcd");
  const replicas = ["r1", "r2", "r3", "r4", "r5"].map((id) => {
    const d = snapshot(base);
    d.replica = id;
    d.insert(2, `<${id}>`); // same visible position
    return d;
  });

  const texts: string[] = [];
  const orders = [
    [0, 1, 2, 3, 4],
    [4, 3, 2, 1, 0],
    [2, 0, 4, 1, 3],
    [1, 3, 0, 4, 2],
  ];
  for (const order of orders) {
    const acc = new Doc("acc");
    for (const i of order) acc.merge(snapshot(replicas[i]));
    texts.push(acc.text());
  }
  for (const t of texts) assert.equal(t, texts[0]);
  for (const r of ["r1", "r2", "r3", "r4", "r5"]) assert.ok(texts[0].includes(`<${r}>`));
});
