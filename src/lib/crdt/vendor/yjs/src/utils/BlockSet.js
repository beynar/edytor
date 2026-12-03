import * as decoding from './bin.js'
import * as encoding from './bin.js'

import { createID, ID } from './ID.js'
import { Item } from '../structs/Item.js'
import { readItemContent } from '../ynode.js'
import { findIndexCleanStart, splitStruct } from './transaction-helpers.js'
import { Skip } from '../structs/Skip.js'
import { IdRange, descEntries } from './ids.js'
import { GC } from '../structs/GC.js'
import { writeStructs } from './encoding-helpers.js'

/**
 * @param {UpdateDecoder} decoder The decoder object to read data from.
 * @return {BlockSet}
 *
 * @private
 * @function
 */
export const readBlockSet = (decoder) => {
  const clientRefs = new BlockSet()
  const numOfStateUpdates = decoding.readVarUint(decoder.restDecoder)
  for (let i = 0; i < numOfStateUpdates; i++) {
    const numberOfBlocks = decoding.readVarUint(decoder.restDecoder)
    if (numberOfBlocks > decoder.restDecoder.arr.length - decoder.restDecoder.pos) {
      throw new Error('Unexpected end of array')
    }
    /** @type {Array<GC|Item|Skip>} */
    const refs = []
    const client = decoder.readClient()
    let clock = decoding.readVarUint(decoder.restDecoder)
    clientRefs.clients.set(client, new BlockRange(refs))
    for (let j = 0; j < numberOfBlocks; j++) {
      const info = decoder.readInfo()
      switch (15 & info) { // YP27: content refs fit four bits
        case 0: { // GC
          const len = decoder.readLen()
          refs.push(new GC(createID(client, clock), len))
          clock += len
          break
        }
        case 10: { // Skip Block
          const len = decoding.readVarUint(decoder.restDecoder)
          refs.push(new Skip(createID(client, clock), len))
          clock += len
          break
        }
        default: { // Item with content
          const cantCopyParentInfo = (info & 192) === 0
          const block = new Item(
            createID(client, clock),
            null,
            (info & 128) === 128 ? decoder.readLeftID((info & 32) === 32) : null,
            null,
            (info & 64) === 64 ? decoder.readRightID() : null,
            cantCopyParentInfo ? ((info & 16) === 16 ? decoder.readKey() : decoder.readLeftID()) : null,
            cantCopyParentInfo && (info & 32) === 32 ? decoder.readKey() : null,
            readItemContent(decoder, info, createID(client, clock))
          )
          refs.push(block)
          clock += block.length
        }
      }
    }
  }
  return clientRefs
}

/**
 * @param {UpdateEncoder} encoder
 * @param {BlockSet} blocks
 */
export const writeBlockSet = (encoder, blocks) => {
  encoding.writeVarUint(encoder.restEncoder, blocks.clients.size)
  for (const [client, blockrange] of descEntries(blocks.clients)) {
    writeStructs(encoder, blockrange.refs, client, [new IdRange(0, Number.MAX_SAFE_INTEGER)])
  }
}

export class BlockRange {
  /** @param {Array<Item|GC|Skip>} refs */
  constructor (refs) {
    this.i = 0
    /** @type {Array<Item | GC | Skip>} */
    this.refs = refs
  }
}

export class BlockSet {
  constructor () {
    /** @type {Map<number, BlockRange>} */
    this.clients = new Map()
  }

  /**
   * Remove id-ranges from update - convert them to skip if applicable.
   *
   * @param {IdSet} exclude
   */
  exclude (exclude) {
    const clientids = this.clients.size < exclude.clients.size ? this.clients.keys() : exclude.clients.keys()
    for (const client of clientids) {
      const range = exclude.clients.get(client)
      const structs = this.clients.get(client)?.refs
      if (range == null || structs == null) continue // YP23: the other clients are excluded too
      const idranges = range.getIds()
      for (let i = 0; i < idranges.length; i++) {
        const range = idranges[i]
        const firstStruct = structs[0]
        let lastStruct = structs[structs.length - 1]
        if (range.clock >= lastStruct.id.clock + lastStruct.length) continue
        if (range.clock + range.len <= firstStruct.id.clock) continue
        let startIndex = 0
        if (range.clock > firstStruct.id.clock) {
          startIndex = findIndexCleanStart(null, structs, range.clock)
        }
        lastStruct = structs[structs.length - 1]
        let endIndex = structs.length
        if (range.clock + range.len < lastStruct.id.clock + lastStruct.length) {
          endIndex = findIndexCleanStart(null, structs, range.clock + range.len)
        }
        if (startIndex < endIndex) {
          structs[startIndex] = new Skip(new ID(client, range.clock), range.len)
          const d = endIndex - startIndex
          if (d > 1) structs.splice(startIndex + 1, d - 1)
        }
      }
    }
  }

  /** @param {BlockSet} inserts */
  insertInto (inserts) {
    inserts.clients.forEach((newranges, clientid) => {
      const ranges = this.clients.get(clientid)
      if (ranges == null) {
        this.clients.set(clientid, newranges)
      } else {
        const localIsLeft = ranges.refs[0].id.clock < newranges.refs[0].id.clock
        const leftRanges = (localIsLeft ? ranges : newranges).refs
        const rightRanges = (localIsLeft ? newranges : ranges).refs
        const lastBlockLeft = leftRanges[leftRanges.length - 1]
        const firstBlockRight = rightRanges[0]
        const gapSize = firstBlockRight.id.clock - lastBlockLeft.id.clock - lastBlockLeft.length
        if (gapSize >= 0) {
          if (gapSize > 0) leftRanges.push(new Skip(new ID(clientid, lastBlockLeft.id.clock + lastBlockLeft.length), gapSize))
          for (let i = 0; i < rightRanges.length; i++) leftRanges.push(rightRanges[i])
          ranges.refs = leftRanges
        } else {
          /** @type {Array<GC|Item|Skip>} */
          const result = []
          let nextExpectedClock = leftRanges[0].id.clock
          /** @param {Item|GC|Skip} block */
          const addToResult = block => {
            result.push(block)
            nextExpectedClock = block.id.clock + block.length
          }
          const sides = [
            { r: leftRanges, i: 0, b: /** @type {Item|GC|Skip|undefined} */ (leftRanges[0]) },
            { r: rightRanges, i: 0, b: /** @type {Item|GC|Skip|undefined} */ (rightRanges[0]) }
          ]
          /** @param {{ r: Array<Item|GC|Skip>, i: number, b: Item|GC|Skip|undefined }} s */
          const apply = s => {
            while (s.b !== undefined && (s.b.constructor === Skip || s.b.id.clock + s.b.length <= nextExpectedClock)) {
              s.b = s.r[++s.i]
            }
            if (s.b !== undefined && s.b.id.clock < nextExpectedClock && s.b.id.clock + s.b.length > nextExpectedClock) {
              s.b = splitStruct(null, s.b, s.b.id.clock + s.b.length - nextExpectedClock)
            }
            while (s.b !== undefined && s.b.id.clock === nextExpectedClock && s.b.constructor !== Skip) {
              addToResult(s.b)
              s.b = s.r[++s.i]
            }
          }
          const [L, R] = sides
          while (L.i < L.r.length && R.i < R.r.length) {
            apply(L)
            apply(R)
            const gap = Math.min(L.b?.id.clock || 0, R.b?.id.clock || 0) - nextExpectedClock
            if (gap > 0) addToResult(new Skip(new ID(clientid, nextExpectedClock), gap))
          }
          for (const s of sides) {
            while (s.i < s.r.length) {
              apply(s)
              if (s.b !== undefined && s.b.id.clock > nextExpectedClock) {
                addToResult(new Skip(new ID(clientid, nextExpectedClock), s.b.id.clock - nextExpectedClock))
              }
            }
          }
          ranges.refs = result
        }
      }
    })
    inserts.clients.clear()
  }
}
