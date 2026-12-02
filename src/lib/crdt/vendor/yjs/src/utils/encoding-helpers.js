import * as encoding from 'lib0-v14/encoding'

import { findIndexSS } from './transaction-helpers.js'
import { Skip } from '../structs/Skip.js'
import { createID } from './ID.js'
import { writeIdSet, descEntries } from './ids.js'

/**
 * @param {UpdateEncoder} encoder
 * @param {Array<GC|Item|Skip>} structs All structs by `client`
 * @param {number} client
 * @param {Array<IdRange>} idranges
 *
 * @function
 */
export const writeStructs = (encoder, structs, client, idranges) => {
  let structsToWrite = 0 // this accounts for the skips
  /** @type {Array<{ start: number, end: number, startClock: number, endClock: number }>} */
  const indexRanges = []
  const firstPossibleClock = structs[0].id.clock
  const lastStruct = structs[structs.length - 1]
  const lastPossibleClock = lastStruct.id.clock + lastStruct.length
  idranges.forEach(idrange => {
    const startClock = Math.max(idrange.clock, firstPossibleClock)
    const endClock = Math.min(idrange.clock + idrange.len, lastPossibleClock)
    if (startClock >= endClock) return
    const start = findIndexSS(structs, startClock)
    const end = findIndexSS(structs, endClock - 1) + 1
    structsToWrite += end - start
    indexRanges.push({ start, end, startClock, endClock })
  })
  structsToWrite += idranges.length - 1
  let clock = indexRanges[0].startClock
  encoding.writeVarUint(encoder.restEncoder, structsToWrite)
  encoder.writeClient(client)
  encoding.writeVarUint(encoder.restEncoder, clock)
  indexRanges.forEach(indexRange => {
    const skipLen = indexRange.startClock - clock
    if (skipLen > 0) {
      new Skip(createID(client, clock), skipLen).write(encoder, 0)
      clock += skipLen
    }
    for (let i = indexRange.start; i < indexRange.end; i++) {
      const struct = structs[i]
      const structEnd = struct.id.clock + struct.length
      const offsetEnd = Math.max(structEnd - indexRange.endClock, 0)
      struct.write(encoder, clock - struct.id.clock, offsetEnd)
      clock = structEnd - offsetEnd
    }
  })
}

/**
 * @param {UpdateEncoder} encoder
 * @param {StructStore} store
 * @param {IdSet} idset
 */
export const writeStructsFromIdSet = (encoder, store, idset) => {
  encoding.writeVarUint(encoder.restEncoder, idset.clients.size)
  for (const [client, ids] of descEntries(idset.clients)) {
    const structs = /** @type {Array<GC|Item>} */ (store.clients.get(client))
    writeStructs(encoder, structs, client, ids.getIds())
  }
}

/**
 * @param {UpdateEncoder} encoder
 * @param {Transaction} transaction
 */
export const writeStructsFromTransaction = (encoder, transaction) => writeStructsFromIdSet(encoder, transaction.doc.store, transaction.insertSet)

/**
 * @param {UpdateEncoder} encoder
 * @param {Transaction} transaction
 * @return {boolean} Whether data was written.
 */
export const writeUpdateMessageFromTransaction = (encoder, transaction) => {
  if (transaction.deleteSet.clients.size === 0 && transaction.insertSet.clients.size === 0) {
    return false
  }
  writeStructsFromTransaction(encoder, transaction)
  writeIdSet(encoder, transaction.deleteSet)
  return true
}
