/**
 * RGA (Replicated Growable Array) sequence CRDT.
 *
 * Nodes hold a stable id `{ replica, seq }` (seq is a Lamport clock), `after`
 * (predecessor id; null = head) and a `deleted` tombstone. merge() unions the
 * id-keyed character maps, so it is commutative, associative and idempotent by
 * construction. Rendering is a depth-first walk from the head; siblings sharing
 * a predecessor order by seq descending, ties by replica id descending.
 *
 * seq must be primary: a local insert takes seq = (max seq seen) + 1, so it
 * sorts ahead of every existing child of its anchor and lands exactly at the
 * requested visible index. Replica id still decides concurrent same-position
 * inserts, which tie on seq.
 */


export interface Id {
  replica: string;
  seq: number;
}

export interface Char {
  id: Id;
  after: Id | null;
  ch: string;
  deleted: boolean;
}

export interface DocJSON {
  replica: string;
  clock: number;
  chars: Char[];
}

const HEAD = "";

/** Map key for an id. NUL is not allowed in replica ids, so keys are unambiguous. */
function idKey(id: Id): string {
  return `${id.replica}\u0000${id.seq}`;
}

/** Deterministic sibling order: Lamport seq descending, ties by replica descending. */
function compareIds(a: Id, b: Id): number {
  if (a.seq !== b.seq) return b.seq - a.seq;
  if (a.replica === b.replica) return 0;
  return a.replica < b.replica ? 1 : -1;
}

function copyId(id: Id): Id {
  return { replica: id.replica, seq: id.seq };
}

export class Doc {
  replica: string;
  clock: number;
  chars: Map<string, Char>;

  constructor(replica: string) {
    if (typeof replica !== "string" || replica.length === 0) {
      throw new TypeError("replica id must be a non-empty string");
    }
    if (replica.includes("\u0000")) {
      throw new TypeError("replica id must not contain NUL");
    }
    this.replica = replica;
    this.clock = 0;
    this.chars = new Map();
  }

  /** Insert `text` at visible index `index`; index === length appends. */
  insert(index: number, text: string): this {
    const visible = this.visible();
    if (!Number.isInteger(index) || index < 0 || index > visible.length) {
      throw new RangeError(`insert index ${index} out of range 0..${visible.length}`);
    }
    if (typeof text !== "string") throw new TypeError("insert text must be a string");
    let after: Id | null = index === 0 ? null : copyId(visible[index - 1].id);
    for (const ch of Array.from(text)) {
      const id: Id = { replica: this.replica, seq: ++this.clock };
      this.chars.set(idKey(id), { id, after, ch, deleted: false });
      after = copyId(id);
    }
    return this;
  }

  /** Tombstone `count` visible characters starting at visible index `index`. */
  delete(index: number, count: number): this {
    const visible = this.visible();
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(count) ||
      index < 0 ||
      count < 0 ||
      index + count > visible.length
    ) {
      throw new RangeError(
        `delete range ${index}+${count} out of range 0..${visible.length}`,
      );
    }
    for (let k = 0; k < count; k++) visible[index + k].deleted = true;
    return this;
  }

  /** All characters (tombstones included) in document order. */
  ordered(): Char[] {
    const children = new Map<string, Char[]>();
    for (const c of this.chars.values()) {
      const parent = c.after ? idKey(c.after) : HEAD;
      // Orphans (malformed input) fall back to the head so rendering terminates.
      const key = this.chars.has(parent) ? parent : HEAD;
      const list = children.get(key);
      if (list) list.push(c);
      else children.set(key, [c]);
    }
    for (const list of children.values()) list.sort((a, b) => compareIds(a.id, b.id));
    const out: Char[] = [];
    const seen = new Set<string>();
    // Iterative depth-first pre-order. A recursive walk overflows the call stack
    // once a document's chain depth reaches a few thousand characters (a
    // sequential append chain is one node deep per character).
    const stack: Char[] = [];
    const pushChildren = (parentKey: string): void => {
      const list = children.get(parentKey);
      if (list === undefined) return;
      for (let i = list.length - 1; i >= 0; i--) {
        const key = idKey(list[i].id);
        if (seen.has(key)) continue; // guards against malformed cyclic input
        seen.add(key);
        stack.push(list[i]);
      }
    };
    pushChildren(HEAD);
    while (stack.length > 0) {
      const c = stack.pop() as Char;
      out.push(c);
      pushChildren(idKey(c.id));
    }
    return out;
  }

  /** Visible characters (tombstones filtered out) in document order. */
  visible(): Char[] {
    return this.ordered().filter((c) => !c.deleted);
  }

  get length(): number {
    return this.visible().length;
  }

  /** Plain document text as every converged replica will render it. */
  text(): string {
    let out = "";
    for (const c of this.ordered()) if (!c.deleted) out += c.ch;
    return out;
  }

  /**
   * Union this state with `other`. Mutates and returns `this`.
   * Union of maps keyed by id: order of calls never matters.
   */
  merge(other: Doc): this {
    if (!(other instanceof Doc)) throw new TypeError("merge expects a Doc");
    for (const remote of other.chars.values()) {
      const key = idKey(remote.id);
      const local = this.chars.get(key);
      if (local === undefined) {
        this.chars.set(key, {
          id: copyId(remote.id),
          after: remote.after ? copyId(remote.after) : null,
          ch: remote.ch,
          deleted: remote.deleted,
        });
      } else if (remote.deleted) {
        // Deletion is a one-way latch: a local live copy cannot undo it.
        local.deleted = true;
      }
      // Lamport clock: stay ahead of every seq ever observed anywhere.
      if (remote.id.seq > this.clock) this.clock = remote.id.seq;
    }
    if (other.clock > this.clock) this.clock = other.clock;
    return this;
  }

  clone(): Doc {
    return Doc.fromJSON(this.toJSON());
  }

  /** Snapshot suitable for any transport (JSON over WebSocket, HTTP, a file). */
  toJSON(): DocJSON {
    return {
      replica: this.replica,
      clock: this.clock,
      chars: this.ordered().map((c) => ({
        id: copyId(c.id),
        after: c.after ? copyId(c.after) : null,
        ch: c.ch,
        deleted: c.deleted,
      })),
    };
  }

  static fromJSON(json: DocJSON): Doc {
    if (json === null || typeof json !== "object" || !Array.isArray(json.chars)) {
      throw new TypeError("invalid Doc JSON: chars must be an array");
    }
    const doc = new Doc(json.replica);
    doc.clock = Number.isInteger(json.clock) ? json.clock : 0;
    for (const c of json.chars) {
      const ch: Char = {
        id: copyId(c.id),
        after: c.after ? copyId(c.after) : null,
        ch: c.ch,
        deleted: Boolean(c.deleted),
      };
      doc.chars.set(idKey(ch.id), ch);
      if (ch.id.seq > doc.clock) doc.clock = ch.id.seq;
    }
    return doc;
  }
}
