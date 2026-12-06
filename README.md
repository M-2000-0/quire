# quire

[![CI](https://github.com/M-2000-0/quire/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/M-2000-0/quire/actions/workflows/ci.yml)

TypeScript · ~210 lines of source · no dependencies, Node's built-in test runner

A sequence CRDT for collaborative text, with convergence proven by fuzzing, not by demo.

**The failure it prevents:** two people edit the same document offline, reconnect, and one person's paragraph disappears or the text interleaves into garbage. A server is not the source of truth here; merge is.

**The claim:** merge is commutative, associative and idempotent, so replicas that saw operations in any order still render byte-identical text.

## Design

Per-replica RGA (Replicated Growable Array):

- Every character is a node with a stable id `{ replica, seq }`, an `after` pointer to its predecessor (null = document head), and a `deleted` tombstone flag.
- A local insert at visible index `i` anchors after the character at visible index `i-1`; delete at visible index `i` tombstones that character. Deletes are never removed, so they cannot be resurrected.
- `merge` is a union of character maps keyed by id, so
  - commutative: `a.merge(b)` and `b.merge(a)` render the same text,
  - associative: grouping of merges does not matter,
  - idempotent: merging the same state twice changes nothing.
- Rendering is a depth-first walk from the head. Siblings sharing a predecessor are ordered by `seq` descending (Lamport clock), ties broken by replica id descending. That makes the order total and replica-independent, so every peer produces identical text and independent documents concatenate instead of interleaving.
- Concurrent inserts at the same position both survive; replica id, not arrival order, breaks the tie.
- `seq` is a Lamport clock (`max seq seen + 1`) rather than a dense per-replica counter. A new insert therefore sorts ahead of every existing child of its anchor and lands exactly at the requested index. Ordering replica ids first would break that after a merge, when the anchor already has children from a higher-sorting replica.

## API

```ts
class Doc {
  constructor(replica: string)
  insert(index: number, text: string): this
  delete(index: number, count: number): this
  text(): string
  get length(): number
  merge(other: Doc): this        // union of states, mutates and returns this
  toJSON(): DocJSON
  static fromJSON(json: DocJSON): Doc
}
```

`toJSON` / `fromJSON` are the transport: whole-state snapshots over WebSocket, HTTP, or a file drop. `merge` accepts any peer's state in any order.

## Tests

Node 24 runs the TypeScript directly (type stripping), so there is no build step and no dependencies:

```sh
npm test        # node --test test/*.test.ts
```

The suite covers:

- Seeded fuzzer (mulberry32, 5 fixed seeds): 5 replicas, 3 rounds of 50 random inserts/deletes each with partial random gossip between rounds, then all states folded in random orders. Asserts byte-identical text for every order and every replica, plus idempotent re-merging (including self-merge) and JSON roundtrip stability.
- Concurrent same-position inserts from two replicas: both characters survive, both sides agree, and the merge result is a fixed string.
- Concurrent same-position inserts from all five replicas at random positions: every contribution survives.
- Delete/insert race: a concurrent insert anchored on a character another replica deleted leaves the text live and the deleted character gone, before and after redundant re-merges.
- Merge laws: all permutations of three replicas agree, grouping is irrelevant, repeated merging is a no-op.
- JSON roundtrip preserves text, tombstones and the Lamport clock.

## Not included

- No browser demo. The earlier plan had a two-pane demo with a partition toggle; the fuzz suite is the evidence instead.
- No incremental operation log. Sync ships whole `Doc` snapshots, which keeps merge trivially correct; a delta/compaction format is future work if document size demands it.

## Limits

- Tombstones are never collected, so a long-lived document grows with every edit.
- Rendering sorts siblings on each call; fine at document scale, not a layout engine.

Status: passing — 10 tests on CI ([run history](https://github.com/M-2000-0/quire/actions)).

---

Part of a ten-repo systems portfolio — [M-2000-0](https://github.com/M-2000-0). MIT licensed.
