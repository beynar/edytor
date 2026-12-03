import * as decoding from './bin.js'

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
  for (const r of bs.clients.values()) {
    for (let i = 0; i < r.refs.length; i++) structs.push(r.refs[i])
  }
  return {
    structs,
    ds: readIdSet(dec)
  }
}
