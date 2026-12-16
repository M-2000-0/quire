import { test } from "node:test";
import assert from "node:assert/strict";
import { Doc } from "../src/rga.ts";

/** Independent replica starting from a snapshot of `doc`'s state. */
function fork(doc: Doc, replica: string): Doc {
  const copy = Doc.fromJSON(JSON.parse(JSON.stringify(doc.toJSON())));
  copy.replica = replica;
  return copy;
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = items.slice(0, i).concat(items.slice(i + 1));
    for (const p of permutations(rest)) out.push([items[i], ...p]);
  }
  return out;
}

function mergeAll(docs: Doc[], replica = "acc"): Doc {
  const acc = new Doc(replica);
  for (const d of docs) acc.merge(d);
  return acc;
}

test("insert in the middle and repeatedly at the same visible index", () => {
  const d = new Doc("a");
  assert.equal(d.text(), "");
  d.insert(0, "ab");
  d.insert(1, "X");
  assert.equal(d.text(), "aXb");
  // Same anchor again: newest local insert goes nearest the anchor.
  d.insert(1, "Y");
  assert.equal(d.text(), "aYXb");
  d.insert(0, "z");
  assert.equal(d.text(), "zaYXb");
  assert.equal(d.length, 5);
  // Astral characters are one node each (Array.from splits by code point).
  d.insert(5, " 🚀");
  assert.equal(Array.from(d.text()).length, 7);
  d.insert(6, "!");
  assert.equal(d.text(), "zaYXb !🚀");
});

test("multi-code-point text survives roundtrips", () => {
  const d = new Doc("a");
  d.insert(0, "héllo 🚀");
  assert.equal(d.text(), "héllo 🚀");
  const back = Doc.fromJSON(JSON.parse(JSON.stringify(d.toJSON())));
  assert.equal(back.text(), "héllo 🚀");
});

test("delete tombstones and keeps visible indices consistent", () => {
  const d = new Doc("a");
  d.insert(0, "abcdef");
  d.delete(1, 2);
  assert.equal(d.text(), "adef");
  assert.equal(d.length, 4);
  d.delete(0, 1);
  assert.equal(d.text(), "def");
  // Inserting into a region that contains tombstones anchors on the visible char.
  d.insert(1, "X");
  assert.equal(d.text(), "dXef");
  assert.throws(() => d.delete(0, 99), RangeError);
  assert.throws(() => d.insert(99, "?"), RangeError);
});

test("merge of independent documents concatenates without interleaving", () => {
  const a = new Doc("a");
  a.insert(0, "abc");
  const b = new Doc("b");
  b.insert(0, "xyz");
  // Replica id descending puts "b" (xyz) first.
  assert.equal(mergeAll([a, b]).text(), "xyzabc");
  assert.equal(mergeAll([b, a]).text(), "xyzabc");
});

test("concurrent same-position inserts: both survive, both sides agree", () => {
  const seed = new Doc("s");
  seed.insert(0, "hello");
  const a = fork(seed, "a");
  const b = fork(seed, "b");
  a.insert(5, "!!");
  b.insert(5, "??");

  const ab = a.clone();
  ab.replica = "ab";
  ab.merge(b);
  const ba = b.clone();
  ba.replica = "ba";
  ba.merge(a);

  assert.equal(ab.text(), "hello??!!");
  assert.equal(ba.text(), ab.text());
  assert.ok(ab.text().includes("!!") && ab.text().includes("??"));
  assert.equal(ab.length, 9);
});

test("delete/insert race never resurrects text", () => {
  const base = new Doc("s");
  base.insert(0, "abc");
  const a = fork(base, "a");
  const b = fork(base, "b");
  a.delete(1, 1); // remove "b"
  b.insert(2, "X"); // anchor after "b" while "b" is still alive on b
  assert.equal(a.text(), "ac");
  assert.equal(b.text(), "abXc");

  const ab = a.clone();
  ab.replica = "ab";
  ab.merge(b);
  const ba = b.clone();
  ba.replica = "ba";
  ba.merge(a);
  assert.equal(ab.text(), "aXc");
  assert.equal(ba.text(), "aXc");
  assert.ok(!ab.text().includes("b"));

  // Re-merging the live side, or round-tripping through JSON, must not revive it.
  ab.merge(b);
  ab.merge(Doc.fromJSON(JSON.parse(JSON.stringify(b.toJSON()))));
  ab.merge(ab.clone());
  assert.equal(ab.text(), "aXc");
});

test("merge is commutative, associative and idempotent", () => {
  const base = new Doc("s");
  base.insert(0, "abc");
  const a = fork(base, "a");
  a.insert(1, "x");
  a.delete(0, 1);
  const b = fork(base, "b");
  b.insert(3, "y");
  b.delete(2, 1);
  const c = fork(base, "c");
  c.insert(0, "z");

  const docs = [a, b, c];
  const texts = permutations(docs).map((order) => mergeAll(order).text());
  for (const t of texts) assert.equal(t, texts[0]);
  // 'a' and 'c' are tombstoned; 'b', 'x', 'y', 'z' all survive.
  assert.deepEqual(Array.from(texts[0]).sort(), ["b", "x", "y", "z"]);

  const left = mergeAll([mergeAll([a, b], "L"), c], "L2");
  const right = mergeAll([a, mergeAll([b, c], "R")], "R2");
  assert.equal(left.text(), right.text());

  const once = mergeAll([a, b, c]);
  const twice = once.clone();
  twice.replica = "twice";
  twice.merge(a).merge(b).merge(c).merge(twice.clone()).merge(twice);
  assert.equal(twice.text(), once.text());
});

test("renders a deeply chained document without exhausting the call stack", () => {
  // A sequential append chain is one node deep per character, so rendering must
  // not recurse per character or a ~6k-character document blows the stack.
  const n = 50_000;
  const d = new Doc("a");
  d.insert(0, "x".repeat(n));
  assert.equal(d.chars.size, n);
  assert.equal(d.length, n);
  assert.equal(d.text().length, n);
  // The suffix is intact and the deep chain still accepts an edit at its end.
  d.insert(n, "END");
  assert.equal(d.text().slice(-3), "END");
  assert.equal(Doc.fromJSON(JSON.parse(JSON.stringify(d.toJSON()))).text().length, n + 3);
});

test("rejects out-of-range edits and treats empty edits as no-ops", () => {
  const d = new Doc("a");
  d.insert(0, "abc");
  // Index bounds checked before any mutation.
  assert.throws(() => d.insert(-1, "x"), RangeError);
  assert.throws(() => d.insert(4, "x"), RangeError); // beyond length
  assert.throws(() => d.insert(1.5, "x"), RangeError);
  assert.throws(() => d.insert(NaN, "x"), RangeError);
  assert.throws(() => d.insert(0, 42 as unknown as string), TypeError);
  assert.throws(() => d.delete(-1, 1), RangeError);
  assert.throws(() => d.delete(0, 4), RangeError); // count exceeds remaining
  assert.throws(() => d.delete(3, 1), RangeError); // index at length with count
  assert.throws(() => d.delete(0, 1.5), RangeError);
  // Empty insert is a valid no-op, but still has to pass the index check.
  assert.equal(d.insert(3, "").text(), "abc");
  assert.equal(d.insert(0, "").text(), "abc");
  assert.throws(() => d.insert(4, ""), RangeError);
  // Zero-length delete changes nothing.
  assert.equal(d.delete(1, 0).text(), "abc");
  // Appending exactly at length is allowed.
  assert.equal(d.insert(3, "d").text(), "abcd");
});

test("toJSON/fromJSON roundtrip preserves text, tombstones and seq space", () => {
  const d = new Doc("a");
  d.insert(0, "abcd");
  d.delete(1, 1);
  const json = d.toJSON();

  const back = Doc.fromJSON(JSON.parse(JSON.stringify(json)));
  assert.equal(back.text(), d.text());
  assert.equal(back.replica, "a");
  assert.equal(back.clock, d.clock);

  // Local ids after a roundtrip must not collide with already-published ones.
  back.insert(3, "Z");
  assert.equal(back.text(), "acdZ");
  assert.equal(back.clock, d.clock + 1);
  const merged = d.clone();
  merged.replica = "m";
  merged.merge(back);
  assert.equal(merged.text(), "acdZ");
});
