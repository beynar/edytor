import * as decoding from 'lib0-v14/decoding'

import { ID } from './ID.js'
import { UPDATE_ENCODING } from './UpdateEncoder.js' // YP24

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * Compact UTF-8 string column decoder (wire-compatible with lib0 `StringDecoder`).
 */
class StringColDecoder {
  /** @param {Uint8Array} uint8Array */
  constructor (uint8Array) {
    this.decoder = new decoding.UintOptRleDecoder(uint8Array)
    this.str = utf8.decode(decoding.readVarUint8Array(this.decoder))
    this.spos = 0
  }

  /** @return {string} */
  read () {
    const end = this.spos + this.decoder.read()
    const res = this.str.slice(this.spos, end)
    this.spos = end
    return res
  }
}

/**
 * @param {decoding.Decoder} dec
 * @param {number} size
 * @return {DataView}
 */
const viewOf = (dec, size) => {
  const bytes = decoding.readUint8Array(dec, size)
  return new DataView(bytes.buffer, bytes.byteOffset, size)
}

// YP24 begin (edytor fork: one string table per update — see UPSTREAM.md YP24)
/**
 * Read a content value written by `writeValue` (lib0's `readAny` layout, its
 * strings and object keys from the update's string table).
 *
 * @param {UpdateDecoder} decoder
 * @return {any}
 */
const readValue = decoder => {
  const rest = decoder.restDecoder
  switch (decoding.readUint8(rest)) {
    case 127: return undefined
    case 126: return null
    case 125: return decoding.readVarInt(rest)
    case 124: return viewOf(rest, 4).getFloat32(0, false)
    case 123: return viewOf(rest, 8).getFloat64(0, false)
    case 122: return viewOf(rest, 8).getBigInt64(0, false)
    case 121: return false
    case 120: return true
    case 119: return decoder.readKey()
    case 118: {
      /** @type {Object<string,any>} */
      const obj = {}
      for (let n = decoding.readVarUint(rest); n > 0; n--) obj[decoder.readKey()] = readValue(decoder)
      return obj
    }
    case 117: {
      const arr = []
      for (let n = decoding.readVarUint(rest); n > 0; n--) arr.push(readValue(decoder))
      return arr
    }
    case 116: return decoding.readVarUint8Array(rest)
    case 115: return decoding.readVarUint(rest) // YP28: a large integer
    case 114: return [decoder.readClient(), decoding.readVarUint(rest)] // YP28: [client, clock]
    default: throw new Error('Unexpected case')
  }
}
// YP24 end

export class UpdateDecoder {
  /**
   * @param {decoding.Decoder} decoder
   */
  constructor (decoder) {
    this.dsCurrVal = 0
    this.restDecoder = decoder
    /** @type {Array<string>} */
    this.keys = []
    // YP24: the feature flag names the encoding; another one (upstream's `0`) is refused
    if (decoding.readVarUint(decoder) !== UPDATE_ENCODING) throw new Error('an update of another encoding')
    const col = () => decoding.readVarUint8Array(decoder)
    this.keyClockDecoder = new decoding.UintOptRleDecoder(col()) // YP24
    this.clientDecoder = new decoding.UintOptRleDecoder(col())
    this.leftClockDecoder = new decoding.IntDiffOptRleDecoder(col())
    this.rightClockDecoder = new decoding.IntDiffOptRleDecoder(col())
    this.infoDecoder = new decoding.RleDecoder(col(), decoding.readUint8)
    this.stringDecoder = new StringColDecoder(col())
    this.typeRefDecoder = new decoding.UintOptRleDecoder(col())
    this.lenDecoder = new decoding.UintOptRleDecoder(col())
    // YP26 begin: the update's client table, read as its indices are
    /** @type {Array<number>} */
    this.clients = []
    // YP26 end
  }

  resetDsCurVal () {
    this.dsCurrVal = 0
  }

  /** @return {number} */
  readDsClock () {
    this.dsCurrVal += decoding.readVarUint(this.restDecoder)
    return this.dsCurrVal
  }

  /** @return {number} */
  readDsLen () {
    const diff = decoding.readVarUint(this.restDecoder) + 1
    this.dsCurrVal += diff
    return diff
  }

  /** @return {ID} */
  readLeftID () {
    return new ID(this.readClient(), this.leftClockDecoder.read())
  }

  /** @return {ID} */
  readRightID () {
    return new ID(this.readClient(), this.rightClockDecoder.read())
  }

  /**
   * Read the next client id.
   * YP26: an index in the update's client table (a new one's id follows it).
   *
   * @return {number}
   */
  readClient () {
    const index = this.clientDecoder.read()
    const clients = this.clients
    if (index === clients.length) clients.push(this.clientDecoder.read())
    else if (index > clients.length) throw new Error('an unknown client')
    return clients[index]
  }

  /**
   * YP26: a delete set's client, from the client table.
   * @return {number}
   */
  readDsClient () {
    return this.readClient()
  }

  /** @return {number} info An unsigned 8-bit integer */
  readInfo () {
    return /** @type {number} */ (this.infoDecoder.read())
  }

  /** @return {string} */
  readString () {
    return this.stringDecoder.read()
  }

  /** @return {number} An unsigned 8-bit integer */
  readTypeRef () {
    return this.typeRefDecoder.read()
  }

  /** @return {number} */
  readLen () {
    return this.lenDecoder.read()
  }

  /** @return {any} */
  readAny () {
    return readValue(this) // YP24
  }

  /** @return {Uint8Array} */
  readBuf () {
    return decoding.readVarUint8Array(this.restDecoder)
  }

  /** @return {string} */
  readKey () {
    // YP24: `0` a new string, else the index of a known one plus one
    const keyClock = this.keyClockDecoder.read()
    if (keyClock === 0) {
      const key = this.stringDecoder.read()
      this.keys.push(key)
      return key
    }
    if (keyClock > this.keys.length) throw new Error('an unknown key')
    return this.keys[keyClock - 1]
  }
}
