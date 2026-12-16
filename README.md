# quire

[![CI](https://github.com/M-2000-0/quire/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/M-2000-0/quire/actions/workflows/ci.yml)

A sequence CRDT for collaborative text. Dependency-free, ~220 lines of TypeScript,
runs on Node 24 with no build step.

Two people edit the same document offline. They reconnect. Nothing should vanish
and nothing should shuffle into garbage. In quire there is no server acting as the
source of truth — the merge function is the whole correctness story, so the merge
function is what the tests hammer.

```
merge is commutative, associative and idempotent
  ⇒ replicas that applied the same edits in different orders render byte-identical text
```

## The data model

Every character is a node:

```ts
interface Char {
  id:      { replica: string; seq: number }; // stable, globally unique
  after:   { replica: string; seq: number } | null; // predecessor; null = document head
  ch:      string;   // one Unicode code point
  deleted: boolean;  // tombstone
}
```

A `Doc` is `Map<idKey, Char>` plus a Lamport `clock`. There is no tree to rebalance
and no ordering stored on disk: **order is recomputed, deterministically, from the
node set.**

- `insert(index, text)` anchors the first new character after the character
  currently at visible index `index - 1` (`null` at index 0), then chains the
  remaining code points after it. `Array.from` splits by code point, so an astral
  character such as 🚀 is one node, not two broken halves.
- `delete(index, count)` flips `deleted` on the nodes currently occupying those
  visible slots. Deletes are tombstones that are never collected, so deleted text
  cannot be resurrected by a late merge.
- Rendering is a depth-first walk from the head. Siblings that share a predecessor
  are ordered by `seq` descending, with ties broken by replica id descending. That
  is a total order computed identically on every replica.

### Why `seq` is primary and the replica id is the tie-break

A local insert takes `seq = (max seq seen so far) + 1` — a Lamport clock — so it
outranks every existing child of its anchor and therefore lands exactly at the
requested visible index. This only works because `seq` is compared *before* the
replica id. If replica ids were compared first, a freshly typed character from a
"low" replica would fail to sort to the front of an anchor that already had
children from a "high" replica after a merge, and the insert would silently land in
the wrong place. `seq` sorts by recency; the replica id only decides genuine
concurrent ties, so arrival order never matters and both same-position inserts
survive.

### Why the merge laws hold by construction

`merge` is a union of the id-keyed character maps, with a tombstone treated as a
one-way latch (`deleted` can only go `false → true`) and `clock` taking the max.
Union, OR and max are all commutative, associative and idempotent, so the merged
*state* is too — and since rendering is a pure function of the state, so is the
rendered text. Convergence is not a coincidence of the ordering heuristics; it is
the structure of the state itself.

## API

```ts
class Doc {
  constructor(replica: string)          // replica id: non-empty, no NUL
  insert(index: number, text: string): this   // index === length appends
  delete(index: number, count: number): this  // count === 0 is a no-op
  text(): string                        // converged visible text
  get length(): number
  merge(other: Doc): this               // union; mutates and returns this
  clone(): Doc
  toJSON(): DocJSON
  static fromJSON(json: DocJSON): Doc
}
```

`toJSON` / `fromJSON` are the transport: a full document snapshot you can send over
a WebSocket, an HTTP body, or a file. Because `merge` accepts any peer's whole state
in any order, a client does not need an operation log or an ordering guarantee from
the network.

## Tests

Node 24 executes the TypeScript directly (type stripping), so the whole project is
`npm test` — no transpiler, no test framework, no dependencies:

```sh
npm test        # node --test test/*.test.ts
```

The suite is 12 tests and its centre of gravity is a **seeded fuzzer**, not a
hand-picked example or a UI. Five replicas make 3 rounds of 50 random inserts and
deletes, with partial random gossip between rounds; the states are then folded in
random orders and compared **byte-for-byte** (`Buffer.compare`, so astral
characters and combining marks are compared as UTF-8, not by JavaScript's UTF-16
`===`). Every order must produce the same bytes, every replica must agree after
full pairwise gossip, and re-merging — including a document with itself — must be a
no-op that does not even change the node count. The PRNG is mulberry32 with fixed
seeds, so a failure is reproducible forever rather than "sometimes".

Around that sit targeted tests for the cases a fuzzer is bad at complaining about:
concurrent same-position inserts (both survive, both sides agree on a fixed
string), the delete/insert race (an insert anchored on a character another replica
deleted stays live while the character stays gone, before and after redundant
re-merges), all merge groupings of three replicas, JSON round-trip fidelity of
tombstones and the clock, out-of-range and empty-edit edge cases, and rendering of
a 50,000-character chain.

### Why there is no browser demo

The interesting failure in a CRDT is not "does a keystroke show up". It is "do two
replicas that saw edits in different orders end up with the same bytes, and does
that stay true as the number of orders grows". A two-pane demo with a partition
toggle shows one lucky ordering. The fuzz suite enumerates many orderings and
asserts the property directly, which is both stronger evidence and cheaper to run
in CI — so that is the evidence here.

## Not included

- No incremental operation log or delta sync. Sync ships whole `Doc` snapshots,
  which keeps `merge` trivially correct. A compacted/delta format is future work if
  document size ever demands it.
- No rich-text attributes, no per-selection awareness, no persistence layer. quire is
  the sequence layer, not an editor.

## Limits

- Tombstones are never collected, so a long-lived document grows with every edit.
- Rendering sorts siblings and rebuilds the order on every call rather than caching
  it. Fine at document scale; this is not a layout engine.
- Ordering is per Unicode code point. Combining marks and emoji ZWJ sequences can be
  split by a delete because quire does not model grapheme clusters.

## License

MIT. See [LICENSE](LICENSE).
