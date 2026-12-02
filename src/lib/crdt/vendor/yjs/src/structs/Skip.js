import * as encoding from 'lib0-v14/encoding'

import { AbstractStruct } from './AbstractStruct.js'

export const structSkipRefNumber = 10

/**
 * @private
 */
export class Skip extends AbstractStruct {
  get deleted () {
    return false
  }

  /**
   * @param {Transaction} transaction
   * @param {number} _offset
   */
  integrate (transaction, _offset) {
    const store = transaction.doc.store
    store.skips.add(this.id.client, this.id.clock, this.length)
    store.add(this)
  }

  /**
   * @param {UpdateEncoder} encoder
   * @param {number} offset
   */
  write (encoder, offset) {
    encoder.writeInfo(structSkipRefNumber)
    // write as VarUint because Skips can't make use of predictable length-encoding
    encoding.writeVarUint(encoder.restEncoder, this.length - offset)
  }
}

/**
 * @type {false}
 */
Skip.prototype.isItem = false
