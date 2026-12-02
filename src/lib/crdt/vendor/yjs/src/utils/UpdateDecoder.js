import * as bin from './bin.js'

import { ID } from './ID.js'
import { UPDATE_ENCODING } from './UpdateEncoder.js'

/** @param {bin.Decoder} dec @param {number} size */
const viewOf = (dec, size) => {
  const bytes = bin.readUint8Array(dec, size)
  return new DataView(bytes.buffer, bytes.byteOffset, size)
}

/** @param {UpdateDecoder} decoder @return {any} */
const readValue = decoder => {
  const rest = decoder.restDecoder
  switch (bin.readUint8(rest)) {
    case 127: return undefined
    case 126: return null
    case 125: return bin.readVarInt(rest)
    case 123: return viewOf(rest, 8).getFloat64(0, false)
    case 122: return viewOf(rest, 8).getBigInt64(0, false)
    case 121: return false
    case 120: return true
    case 119: return decoder.readKey()
    case 118: {
      /** @type {Object<string,any>} */
      const obj = {}
      for (let n = bin.readVarUint(rest); n > 0; n--) obj[decoder.readKey()] = readValue(decoder)
      return obj
    }
    case 117: {
      const arr = []
      for (let n = bin.readVarUint(rest); n > 0; n--) arr.push(readValue(decoder))
      return arr
    }
    case 116: return bin.readVarUint8Array(rest)
    case 115: return bin.readVarUint(rest)
    case 114: return [decoder.readClient(), bin.readVarUint(rest)]
    default: throw new Error('Unexpected case')
  }
}

export class UpdateDecoder {
  /** @param {bin.Decoder} decoder */
  constructor (decoder) {
    this.dsCurrVal = 0
    /** @type {Array<number>} */
    this._lc = []
    /** @type {Array<number>} */
    this._rc = []
    this._lIdx = 0
    this.restDecoder = decoder
    /** @type {Array<string>} */
    this.keys = []
    if (bin.readVarUint(decoder) !== UPDATE_ENCODING) throw new Error('an update of another encoding')
    /** @type {Array<number>} */
    this.clients = []
  }

  resetDsCurVal () { this.dsCurrVal = 0 }

  /** @return {number} */
  readDsClock () {
    return (this.dsCurrVal += bin.readVarUint(this.restDecoder))
  }

  /** @return {number} */
  readDsLen () {
    const diff = bin.readVarUint(this.restDecoder) + 1
    this.dsCurrVal += diff
    return diff
  }

  /** @return {number} */
  _readClientIndex () {
    const index = bin.readVarUint(this.restDecoder)
    const clients = this.clients
    if (index === clients.length) {
      clients.push(bin.readVarUint(this.restDecoder))
      this._lc.push(0)
      this._rc.push(0)
    } else if (index > clients.length) throw new Error('an unknown client')
    return index
  }

  /** @param {boolean} [same] @return {ID} */
  readLeftID (same = false) {
    const i = same ? this._lIdx : (this._lIdx = this._readClientIndex())
    return new ID(this.clients[i], (this._lc[i] += bin.readVarInt(this.restDecoder)))
  }

  /** @return {ID} */
  readRightID () {
    const i = this._readClientIndex()
    return new ID(this.clients[i], (this._rc[i] += bin.readVarInt(this.restDecoder)))
  }

  /** @return {number} */
  readClient () {
    return this.clients[this._readClientIndex()]
  }

  /** @return {number} */
  readDsClient () { return this.readClient() }
  /** @return {number} */
  readInfo () { return bin.readUint8(this.restDecoder) }
  /** @return {string} */
  readString () { return bin.readVarString(this.restDecoder) }
  /** @return {number} */
  readTypeRef () { return bin.readVarUint(this.restDecoder) }
  /** @return {number} */
  readLen () { return bin.readVarUint(this.restDecoder) }
  /** @return {any} */
  readAny () { return readValue(this) }
  /** @return {Uint8Array} */
  readBuf () { return bin.readVarUint8Array(this.restDecoder) }

  /** @return {string} */
  readKey () {
    const word = bin.readVarUint(this.restDecoder)
    if ((word & 1) === 0) {
      const key = bin.utf8Dec.decode(bin.readUint8Array(this.restDecoder, word / 2))
      this.keys.push(key)
      return key
    }
    const index = (word - 1) / 2
    if (index >= this.keys.length) throw new Error('an unknown key')
    return this.keys[index]
  }
}
