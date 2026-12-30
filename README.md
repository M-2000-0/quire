# quire

[![CI](https://github.com/M-2000-0/quire/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/M-2000-0/quire/actions/workflows/ci.yml)

## Scope & invariant
A dependency-free RGA sequence CRDT for collaborative plain text (TypeScript, Node 24, no build step). Core invariant: merge is commutative, associative, and idempotent over document state (id-keyed char map union, tombstone OR latch, Lamport clock max), so replicas that observed the same edits converge to the same rendered text regardless of delivery order.

## Assumes / Guarantees / Non-Goals
| | |
|---|---|
| **Assumes** | Each replica has a stable non-empty replica id (no NUL). Sync transports full document snapshots (`toJSON`/`fromJSON`). Text operations are over Unicode code points (`Array.from`), not grapheme clusters. |
| **Guarantees** | Concurrent inserts at same position both survive; delete is a tombstone (no resurrection by late merge). Deterministic render order from state (sibling order by `seq` desc, replica-id tie-break desc). `merge` mutates-and-returns union state; redundant merges/self-merge are idempotent. |
| **Non-goals** | No incremental op log/delta sync/compaction. No rich-text attributes, presence/cursors, persistence layer, or editor UI. No tombstone garbage collection. Not optimized as a layout engine (render recomputes order). No grapheme-cluster-aware editing semantics. |

## Verification & how to reproduce
```sh
npm test
```

CI: `.github/workflows/ci.yml` runs `npm test` on Node 24 (`ubuntu-latest`, push/pull_request).

Verified in code/config: `package.json` test script is `node --test test/*.test.ts`; 12 `test(...)` cases found across `test/rga.test.ts` and `test/fuzz.test.ts`. Evidence includes a seeded deterministic fuzz test (mulberry32, fixed seeds) with multi-replica random insert/delete + partial gossip, byte-for-byte convergence checks (`Buffer.compare`), full-gossip agreement, and idempotent re-merge checks; plus targeted tests for same-position concurrent inserts, delete/insert race, merge groupings, JSON round-trip (including tombstones/clock), out-of-range/empty-edit edge cases, and large-chain rendering.

## Known failure modes & what still breaks
- Tombstones are never collected; long-lived docs grow with edit history.
- Rendering sorts/rebuilds order on each call (fine at document scale, not a layout engine).
- Code-point splitting can break user-perceived grapheme clusters (emoji ZWJ/combining marks) under delete.
- Full-snapshot sync can be expensive for large docs (no delta compaction).
- No security/auth model; replica IDs/JSON are trusted inputs for correctness testing, not an adversarial wire protocol.

## Status & license
- **Status:** Research/sketch sequence-CRDT library.
- **License:** MIT (`LICENSE`).
- **Proof:** [CI runs](https://github.com/M-2000-0/quire/actions/workflows/ci.yml) · [tests](https://github.com/M-2000-0/quire/tree/main/test) · [src](https://github.com/M-2000-0/quire/tree/main/src)
