// ADR 0091: sparse, fixed-size source anchors; scan *every* target offset so
// insertion/removal before the stable history doesn't destroy alignment.
const ANCHOR = 32;
const MAX_INSTRUCTIONS = 8192;
const BLOCK = 65_536;

/** Returns the COPY/ADD stream only when strictly smaller than full. Never mutates either input. */
export function encodeDelta(base: Uint8Array, body: Uint8Array): Uint8Array | undefined {
  if (base.length < ANCHOR || body.length < ANCHOR || Math.max(base.length, body.length) > 0xffff_ffff) return;
  const bits = Math.min(20, Math.ceil(Math.log2(base.length / ANCHOR)) + 2);
  const index = new Uint32Array(1 << bits);
  const hash = (view: DataView, i: number) =>
    Math.imul(view.getUint32(i, true) ^ Math.imul(view.getUint32(i + 4, true), 0x85ebca77), 0x9e3779b1) >>> (32 - bits);
  const source = new DataView(base.buffer, base.byteOffset, base.byteLength);
  const target = new DataView(body.buffer, body.byteOffset, body.byteLength);
  // Earliest match wins on repeated blocks, leaving more bytes to extend forward.
  for (let i = 0; i + ANCHOR <= base.length; i += ANCHOR) {
    const bucket = hash(source, i);
    if (!index[bucket]) index[bucket] = i + 1;
  }
  // Keep only ranges until we know the exact wire cost. No second large
  // body buffer is needed when full wins, including incompressible input.
  const ops: number[] = [];
  let remainingReads = 128 + 16 * Math.ceil(body.length / BLOCK);
  let lastBlock = -1;
  let cost = 0;
  let literal = 0;
  for (let pos = 0; pos + ANCHOR <= body.length;) {
    let offset = index[hash(target, pos)]! - 1;
    if (offset < 0 || source.getUint32(offset, true) !== target.getUint32(pos, true)) {
      pos++;
      continue;
    }
    let length = 4;
    const limit = Math.min(base.length - offset, body.length - pos);
    while (length < limit && base[offset + length] === body[pos + length]) length++;
    if (length < ANCHOR) {
      pos++;
      continue;
    }
    while (pos > literal && offset > 0 && body[pos - 1] === base[offset - 1]) {
      pos--;
      offset--;
      length++;
    }
    if (pos > literal) {
      ops.push(1, literal, pos - literal);
      cost += 5 + pos - literal;
    }
    // The Edge decrypts source records in 64 KiB blocks and keeps only
    // the most recent block hot. Never produce an over-budget patch.
    const first = Math.floor(offset / BLOCK);
    const last = Math.floor((offset + length - 1) / BLOCK);
    remainingReads -= last - first + Number(first !== lastBlock);
    if (remainingReads < 0) return;
    lastBlock = last;
    ops.push(0, offset, length);
    cost += 9;
    if (cost >= body.length || ops.length >= MAX_INSTRUCTIONS * 3) return;
    pos += length;
    literal = pos;
  }
  if (literal < body.length) {
    ops.push(1, literal, body.length - literal);
    cost += 5 + body.length - literal;
  }
  if (cost >= body.length) return;
  const patch = new Uint8Array(cost);
  const view = new DataView(patch.buffer);
  let at = 0;
  for (let i = 0; i < ops.length; i += 3) {
    const opcode = ops[i]!, start = ops[i + 1]!, length = ops[i + 2]!;
    patch[at++] = opcode;
    if (opcode === 0) {
      view.setUint32(at, start);
      at += 4;
    }
    view.setUint32(at, length);
    at += 4;
    if (opcode === 1) {
      patch.set(body.subarray(start, start + length), at);
      at += length;
    }
  }
  return patch;
}

interface Base {
  revision: string;
  body: Uint8Array;
}

/** One connection/owner, one Edge at a time. Evicting a local base only costs a full upload. */
export class GatewayBases {
  readonly #slots = new Map<string, Base>();
  #bytes = 0;
  #edgeId?: string;

  get(context: string): Base | undefined {
    return this.#slots.get(context);
  }

  forget(context: string): void {
    const old = this.#slots.get(context);
    if (old) {
      this.#bytes -= old.body.length;
      this.#slots.delete(context);
    }
  }

  publish(context: string, revision: string, body: Uint8Array): void {
    this.forget(context);
    if (body.length < ANCHOR || body.length > 64 << 20) return;
    while (this.#slots.size >= 64 || this.#bytes + body.length > 64 << 20) {
      this.forget(this.#slots.keys().next().value!);
    }
    this.#slots.set(context, { revision, body });
    this.#bytes += body.length;
  }

  cursors(edgeId?: string) {
    if (edgeId !== this.#edgeId) this.restore(edgeId);
    return Array.from(this.#slots, ([context_id, base]) => ({ context_id, revision: base.revision }));
  }

  restore(edgeId?: string, contexts?: { context_id: string; revision: string; context_ready: boolean }[]): void {
    for (const [id, base] of this.#slots) {
      let ready = false;
      if (edgeId && edgeId === this.#edgeId && Array.isArray(contexts) && contexts.length <= 64) {
        let seen = false;
        for (const cursor of contexts) {
          if (cursor?.context_id !== id) continue;
          if (seen) { ready = false; break; }
          seen = true;
          ready = cursor.revision === base.revision && cursor.context_ready === true;
        }
      }
      if (!ready) this.forget(id);
    }
    this.#edgeId = edgeId;
  }
}
