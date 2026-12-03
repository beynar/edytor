import * as bin from './bin.js'

// YP24, YP36: single-stream update encoding with per-update string and client tables.
export const UPDATE_ENCODING = 2

const dvBuf = new Uint8Array(8)
const dv = new DataView(dvBuf.buffer)

/** @param {any} x @return {boolean} */
const large = x => Number.isInteger(x) && x > 0x7fffffff && x <= Number.MAX_SAFE_INTEGER

/**
 * Write a content value in lib0's `writeAny` layout, its strings and object
 * keys through the update's string table (`writeKey`).
 *
 * @param {UpdateEncoder} encoder
 * @param {any} data
 */
const writeValue = (encoder, data) => {
  const rest = encoder.restEncoder
  const t = typeof data
  if (t === 'string') {
    bin.write(rest, 119)
    encoder.writeKey(data)
  } else if (t === 'number') {
    if (large(data)) {
      bin.write(rest, 115)
      bin.writeVarUint(rest, data)
    } else if (Number.isInteger(data) && Math.abs(data) <= 0x7fffffff) {
      bin.write(rest, 125)
      bin.writeVarInt(rest, data)
    } else {
      bin.write(rest, 123)
      dv.setFloat64(0, data, false)
      for (let i = 0; i < 8; i++) bin.write(rest, dvBuf[i])
    }
  } else if (t === 'boolean') {
    bin.write(rest, data ? 120 : 121)
  } else if (t === 'bigint') {
    bin.write(rest, 122)
    dv.setBigInt64(0, data, false)
    for (let i = 0; i < 8; i++) bin.write(rest, dvBuf[i])
  } else if (t !== 'object') {
    bin.write(rest, 127)
  } else if (data === null) {
    bin.write(rest, 126)
  } else if (data instanceof Uint8Array) {
    bin.write(rest, 116)
    bin.writeVarUint8Array(rest, data)
  } else if (Array.isArray(data)) {
    if (data.length === 2 && large(data[0]) && Number.isInteger(data[1]) && data[1] >= 0) {
      bin.write(rest, 114)
      encoder.clientIndex(data[0])
      bin.writeVarUint(rest, data[1])
    } else {
      bin.write(rest, 117)
      bin.writeVarUint(rest, data.length)
      for (let i = 0; i < data.length; i++) writeValue(encoder, data[i])
    }
  } else {
    const keys = Object.keys(data)
    bin.write(rest, 118)
    bin.writeVarUint(rest, keys.length)
    for (let i = 0; i < keys.length; i++) {
      encoder.writeKey(keys[i])
      writeValue(encoder, data[keys[i]])
    }
  }
}

export class UpdateEncoder {
  constructor () {
    this.restEncoder = bin.createEncoder()
    bin.writeVarUint(this.restEncoder, UPDATE_ENCODING)
    this.dsCurrVal = 0
    /** @type {Array<number>} */
    this._lc = []
    /** @type {Array<number>} */
    this._rc = []
    this._lClient = -1
    this._lIdx = 0
    /** @type {Map<string,number>} */
    this.keyMap = new Map()
    this.keyClock = 0
    /** @type {Map<number,number>} */
    this.clientTable = new Map()
  }

  resetIdSetCurVal () { this.dsCurrVal = 0 }

  /** @param {number} clock */
  writeIdSetClock (clock) {
    bin.writeVarUint(this.restEncoder, clock - this.dsCurrVal)
    this.dsCurrVal = clock
  }

  /** @param {number} len */
  writeIdSetLen (len) {
    if (len === 0) throw new Error('Unexpected case')
    bin.writeVarUint(this.restEncoder, len - 1)
    this.dsCurrVal += len
  }

  /** @param {number} client @return {number} */
  clientIndex (client) {
    let index = this.clientTable.get(client)
    if (index === undefined) {
      index = this.clientTable.size
      this.clientTable.set(client, index)
      this._lc.push(0)
      this._rc.push(0)
      bin.writeVarUint(this.restEncoder, index)
      bin.writeVarUint(this.restEncoder, client)
    } else {
      bin.writeVarUint(this.restEncoder, index)
    }
    return index
  }

  toUint8Array () {
    return bin.toUint8Array(this.restEncoder)
  }

  /** @param {ID} id @param {boolean} [same] */
  writeLeftID (id, same = false) {
    const i = same ? this._lIdx : (this._lClient = id.client, this._lIdx = this.clientIndex(id.client))
    bin.writeVarInt(this.restEncoder, id.clock - this._lc[i])
    this._lc[i] = id.clock
  }

  /** @param {ID} id */
  writeRightID (id) {
    const i = this.clientIndex(id.client)
    bin.writeVarInt(this.restEncoder, id.clock - this._rc[i])
    this._rc[i] = id.clock
  }

  /** @param {number} client */
  writeClient (client) { this.clientIndex(client) }
  /** @param {number} client */
  writeDsClient (client) { this.clientIndex(client) }
  /** @param {number} info */
  writeInfo (info) { bin.write(this.restEncoder, info) }
  /** @param {string} s */
  writeString (s) { bin.writeVarString(this.restEncoder, s) }
  /** @param {number} info */
  writeTypeRef (info) { bin.writeVarUint(this.restEncoder, info) }
  /** @param {number} len */
  writeLen (len) { bin.writeVarUint(this.restEncoder, len) }
  /** @param {any} any */
  writeAny (any) { writeValue(this, any) }
  /** @param {Uint8Array} buf */
  writeBuf (buf) { bin.writeVarUint8Array(this.restEncoder, buf) }

  /** @param {string} key */
  writeKey (key) {
    const clock = this.keyMap.get(key)
    if (clock === undefined) {
      this.keyMap.set(key, this.keyClock++)
      const bytes = bin.utf8Enc.encode(key)
      bin.writeVarUint(this.restEncoder, bytes.byteLength * 2)
      bin.writeUint8Array(this.restEncoder, bytes)
    } else {
      bin.writeVarUint(this.restEncoder, clock * 2 + 1)
    }
  }
}
