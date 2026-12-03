/**
 * Compact binary encoder/decoder and Observable (YP36: replaces `lib0-v14`
 * in the shipped bundle while keeping the exact `{ cpos, cbuf, bufs }` /
 * `{ arr, pos }` shapes and wire encoding).
 */

export const utf8Enc = new TextEncoder()
export const utf8Dec = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * @typedef {{ cpos: number, cbuf: Uint8Array<ArrayBuffer>, bufs: Array<Uint8Array<ArrayBuffer>> }} Encoder
 * @typedef {{ arr: Uint8Array, pos: number }} Decoder
 */

/** @return {Encoder} */
export const createEncoder = () => ({ cpos: 0, cbuf: new Uint8Array(100), bufs: [] })

/** @param {Encoder} e @return {number} */
export const length = e => {
  let len = e.cpos
  for (let i = 0; i < e.bufs.length; i++) len += e.bufs[i].length
  return len
}

/** @param {Encoder} e @return {Uint8Array<ArrayBuffer>} */
export const toUint8Array = e => {
  const out = new Uint8Array(length(e))
  let cur = 0
  for (let i = 0; i < e.bufs.length; i++) {
    const b = e.bufs[i]
    out.set(b, cur)
    cur += b.length
  }
  out.set(e.cbuf.subarray(0, e.cpos), cur)
  return out
}

/** @param {(e: Encoder) => void} f @return {Uint8Array<ArrayBuffer>} */
export const encode = f => {
  const e = createEncoder()
  f(e)
  return toUint8Array(e)
}

/** @param {Encoder} e @param {number} num */
export const write = (e, num) => {
  if (e.cpos === e.cbuf.length) {
    e.bufs.push(e.cbuf)
    e.cbuf = new Uint8Array(e.cbuf.length * 2)
    e.cpos = 0
  }
  e.cbuf[e.cpos++] = num
}

/** @param {Encoder} e @param {Uint8Array} arr */
export const writeUint8Array = (e, arr) => {
  const len = arr.length
  const rem = e.cbuf.length - e.cpos
  if (len <= rem) {
    e.cbuf.set(arr, e.cpos)
    e.cpos += len
  } else {
    if (e.cpos > 0) e.bufs.push(e.cbuf.subarray(0, e.cpos))
    e.bufs.push(/** @type {Uint8Array<ArrayBuffer>} */ (arr))
    e.cbuf = new Uint8Array(Math.max(e.cbuf.length * 2, len))
    e.cpos = 0
  }
}

/** @param {Encoder} e @param {number} num */
export const writeVarUint = (e, num) => {
  while (num > 127) {
    write(e, 128 | (127 & num))
    num = Math.floor(num / 128)
  }
  write(e, 127 & num)
}

/** @param {Encoder} e @param {number} num */
export const writeVarInt = (e, num) => {
  const neg = num < 0 || (num === 0 && 1 / num < 0)
  if (neg) num = -num
  write(e, (num > 63 ? 128 : 0) | (neg ? 64 : 0) | (63 & num))
  num = Math.floor(num / 64)
  while (num > 0) {
    write(e, (num > 127 ? 128 : 0) | (127 & num))
    num = Math.floor(num / 128)
  }
}

/** @param {Encoder} e @param {Uint8Array} arr */
export const writeVarUint8Array = (e, arr) => {
  writeVarUint(e, arr.byteLength)
  writeUint8Array(e, arr)
}

/** @param {Encoder} e @param {string} str */
export const writeVarString = (e, str) => {
  writeVarUint8Array(e, utf8Enc.encode(str))
}

/** @param {Uint8Array} arr @return {Decoder} */
export const createDecoder = arr => ({ arr, pos: 0 })

/** @param {Decoder} d @return {number} */
export const readUint8 = d => {
  if (d.pos >= d.arr.length) throw new Error('Unexpected end of array')
  return d.arr[d.pos++]
}

/** @param {Decoder} d @param {number} len @return {Uint8Array} */
export const readUint8Array = (d, len) => {
  const end = d.pos + len
  if (end > d.arr.length) throw new Error('Unexpected end of array')
  const view = d.arr.subarray(d.pos, end)
  d.pos = end
  return view
}

/** @param {Decoder} d @return {number} */
export const readVarUint = d => {
  let num = 0
  let mult = 1
  const len = d.arr.length
  while (d.pos < len) {
    const r = d.arr[d.pos++]
    num += (r & 127) * mult
    mult *= 128
    if (r < 128) return num
    if (num > Number.MAX_SAFE_INTEGER) throw new Error('Integer out of range')
  }
  throw new Error('Unexpected end of array')
}

/** @param {Decoder} d @return {number} */
export const readVarInt = d => {
  let r = readUint8(d)
  let num = r & 63
  let mult = 64
  const sign = (r & 64) > 0 ? -1 : 1
  if ((r & 128) === 0) return sign * num
  const len = d.arr.length
  while (d.pos < len) {
    r = d.arr[d.pos++]
    num += (r & 127) * mult
    mult *= 128
    if (r < 128) return sign * num
    if (num > Number.MAX_SAFE_INTEGER) throw new Error('Integer out of range')
  }
  throw new Error('Unexpected end of array')
}

/** @param {Decoder} d @return {Uint8Array} */
export const readVarUint8Array = d => readUint8Array(d, readVarUint(d))

/** @param {Decoder} d @return {string} */
export const readVarString = d => utf8Dec.decode(readVarUint8Array(d))

/**
 * @template {Record<string, (...args: any[]) => any>} EVENTS
 */
export class Observable {
  constructor () {
    /** @type {Map<string, Set<(...args: any[]) => any>>} */
    this._observers = new Map()
  }

  /**
   * @template {keyof EVENTS & string} NAME
   * @param {NAME} name
   * @param {EVENTS[NAME]} f
   */
  on (name, f) {
    let s = this._observers.get(name)
    if (!s) this._observers.set(name, s = new Set())
    s.add(f)
    return f
  }

  /**
   * @template {keyof EVENTS & string} NAME
   * @param {NAME} name
   * @param {EVENTS[NAME]} f
   */
  once (name, f) {
    /** @type {any} */
    const g = (/** @type {any[]} */ ...args) => {
      this.off(name, g)
      f(...args)
    }
    this.on(name, g)
  }

  /**
   * @template {keyof EVENTS & string} NAME
   * @param {NAME} name
   * @param {EVENTS[NAME]} f
   */
  off (name, f) {
    const s = this._observers.get(name)
    if (s && s.delete(f) && s.size === 0) this._observers.delete(name)
  }

  /**
   * @template {keyof EVENTS & string} NAME
   * @param {NAME} name
   * @param {Parameters<EVENTS[NAME]>} args
   */
  emit (name, args) {
    const s = this._observers.get(name)
    if (s) for (const f of Array.from(s)) f(...args)
  }

  destroy () {
    this._observers = new Map()
  }
}
