import * as decoding from 'lib0-v14/decoding'

import { readIdSet } from './ids.js'
import { UpdateDecoder } from './UpdateDecoder.js'
import { readBlockSet } from './BlockSet.js'

/**
 * @param {Uint8Array} update
 */
export const decodeUpdate = (update) => {
  const dec = new UpdateDecoder(decoding.createDecoder(update))
  const bs = readBlockSet(dec)
  const structs = []
  for (const r of bs.clients.values()) structs.push(...r.refs)
  return {
    structs,
    ds: readIdSet(dec)
  }
}
