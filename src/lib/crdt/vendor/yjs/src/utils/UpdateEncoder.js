import * as encoding from 'lib0-v14/encoding'

// YP24 begin (edytor fork: one string table per update — see UPSTREAM.md YP24)
/**
 * The update encoding this fork writes and reads, in upstream's reserved
 * feature-flag varuint (upstream writes `0`): `1`, a string table per update.
 */
export const UPDATE_ENCODING = 1

const utf8 = new TextEncoder()
const dvBuf = new Uint8Array(8)
const dv = new DataView(dvBuf.buffer)

/**
 * Compact UTF-8 string column encoder (wire-compatible with lib0 `StringEncoder`).
 */
class StringColEncoder {
  constructor () {
    /** @type {Array<string>} */
    this.sarr = []
    this.s = ''
    this.lensE = new encoding.UintOptRleEncoder()
  }

  /** @param {string} str */
  write (str) {
    this.s += str
    if (this.s.length > 19) {
      this.sarr.push(this.s)
      this.s = ''
    }
    this.lensE.write(str.length)
  }

  toUint8Array () {
    const enc = encoding.createEncoder()
    this.sarr.push(this.s)
    this.s = ''
    encoding.writeVarUint8Array(enc, utf8.encode(this.sarr.join('')))
    encoding.writeUint8Array(enc, this.lensE.toUint8Array())
    return encoding.toUint8Array(enc)
  }
}

/**
 * YP28: whether `x` is an integer past 31 bits a varint holds exactly.
 *
 * @param {any} x
 * @return {boolean}
 */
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
    encoding.write(rest, 119)
    encoder.writeKey(data)
  } else if (t === 'number') {
    if (large(data)) {
      // YP28: an integer past lib0's 31 bits (a float64 there) as a varint
      encoding.write(rest, 115)
      encoding.writeVarUint(rest, data)
    } else if (Number.isInteger(data) && Math.abs(data) <= 0x7fffffff) {
      encoding.write(rest, 125)
      encoding.writeVarInt(rest, data)
    } else {
      encoding.write(rest, 123)
      dv.setFloat64(0, data, false)
      encoding.writeUint8Array(rest, dvBuf)
    }
  } else if (t === 'boolean') {
    encoding.write(rest, data ? 120 : 121)
  } else if (t === 'bigint') {
    encoding.write(rest, 122)
    dv.setBigInt64(0, data, false)
    encoding.writeUint8Array(rest, dvBuf)
  } else if (t !== 'object') {
    encoding.write(rest, 127)
  } else if (data === null) {
    encoding.write(rest, 126)
  } else if (data instanceof Uint8Array) {
    encoding.write(rest, 116)
    encoding.writeVarUint8Array(rest, data)
  } else if (Array.isArray(data)) {
    if (data.length === 2 && large(data[0]) && Number.isInteger(data[1]) && data[1] >= 0) {
      // YP28: a pair of a large integer and a clock (an item id, a block
      // slot's split key) names its first through the client table
      encoding.write(rest, 114)
      encoder.clientIndex(data[0])
      encoding.writeVarUint(rest, data[1])
    } else {
      encoding.write(rest, 117)
      encoding.writeVarUint(rest, data.length)
      for (let i = 0; i < data.length; i++) writeValue(encoder, data[i])
    }
  } else {
    const keys = Object.keys(data)
    encoding.write(rest, 118)
    encoding.writeVarUint(rest, keys.length)
    for (let i = 0; i < keys.length; i++) {
      encoder.writeKey(keys[i])
      writeValue(encoder, data[keys[i]])
    }
  }
}
// YP24 end

export class UpdateEncoder {
  constructor () {
    this.restEncoder = encoding.createEncoder()
    this.dsCurrVal = 0
    /** @type {Map<string,number>} */
    this.keyMap = new Map()
    /** @type {number} */
    this.keyClock = 0
    this.keyClockEncoder = new encoding.UintOptRleEncoder() // YP24: 0 a new string, else its index + 1
    this.clientEncoder = new encoding.UintOptRleEncoder()
    this.leftClockEncoder = new encoding.IntDiffOptRleEncoder()
    this.rightClockEncoder = new encoding.IntDiffOptRleEncoder()
    this.infoEncoder = new encoding.RleEncoder(encoding.writeUint8)
    this.stringEncoder = new StringColEncoder()
    this.typeRefEncoder = new encoding.UintOptRleEncoder()
    this.lenEncoder = new encoding.UintOptRleEncoder()
    // YP26 begin: one client table per update
    /** @type {Map<number,number>} */
    this.clientTable = new Map()
    // YP26 end
  }

  resetIdSetCurVal () {
    this.dsCurrVal = 0
  }

  /** @param {number} clock */
  writeIdSetClock (clock) {
    const diff = clock - this.dsCurrVal
    this.dsCurrVal = clock
    encoding.writeVarUint(this.restEncoder, diff)
  }

  /** @param {number} len */
  writeIdSetLen (len) {
    if (len === 0) throw new Error('Unexpected case')
    encoding.writeVarUint(this.restEncoder, len - 1)
    this.dsCurrVal += len
  }

  /**
   * YP26: write `client` to the client column as its index in the update's
   * client table, in first-use order: a new client's index (the table's
   * size) is followed by its id, once.
   *
   * @param {number} client
   */
  clientIndex (client) {
    const index = this.clientTable.get(client)
    if (index === undefined) {
      const next = this.clientTable.size
      this.clientTable.set(client, next)
      this.clientEncoder.write(next)
      this.clientEncoder.write(client)
    } else {
      this.clientEncoder.write(index)
    }
  }

  toUint8Array () {
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, UPDATE_ENCODING) // YP24: the feature flag names the encoding
    for (const col of [
      this.keyClockEncoder,
      this.clientEncoder,
      this.leftClockEncoder,
      this.rightClockEncoder,
      this.infoEncoder,
      this.stringEncoder,
      this.typeRefEncoder,
      this.lenEncoder
    ]) {
      encoding.writeVarUint8Array(
        encoder,
        'toUint8Array' in col ? col.toUint8Array() : encoding.toUint8Array(col)
      )
    }
    // @note The rest encoder is appended! (note the missing var)
    encoding.writeUint8Array(encoder, encoding.toUint8Array(this.restEncoder))
    return encoding.toUint8Array(encoder)
  }

  /** @param {ID} id */
  writeLeftID (id) {
    this.clientIndex(id.client) // YP26
    this.leftClockEncoder.write(id.clock)
  }

  /** @param {ID} id */
  writeRightID (id) {
    this.clientIndex(id.client) // YP26
    this.rightClockEncoder.write(id.clock)
  }

  /** @param {number} client */
  writeClient (client) {
    this.clientIndex(client) // YP26
  }

  /**
   * YP26: a delete set's client goes through the client table too.
   * @param {number} client
   */
  writeDsClient (client) {
    this.clientIndex(client)
  }

  /** @param {number} info An unsigned 8-bit integer */
  writeInfo (info) {
    this.infoEncoder.write(info)
  }

  /** @param {string} s */
  writeString (s) {
    this.stringEncoder.write(s)
  }

  /** @param {number} info An unsigned 8-bit integer */
  writeTypeRef (info) {
    this.typeRefEncoder.write(info)
  }

  /** @param {number} len */
  writeLen (len) {
    this.lenEncoder.write(len)
  }

  /** @param {any} any */
  writeAny (any) {
    writeValue(this, any) // YP24
  }

  /** @param {Uint8Array} buf */
  writeBuf (buf) {
    encoding.writeVarUint8Array(this.restEncoder, buf)
  }

  /** @param {string} key */
  writeKey (key) {
    const clock = this.keyMap.get(key)
    if (clock === undefined) {
      this.keyMap.set(key, this.keyClock++)
      this.keyClockEncoder.write(0)
      this.stringEncoder.write(key)
    } else {
      this.keyClockEncoder.write(clock + 1)
    }
  }
}
