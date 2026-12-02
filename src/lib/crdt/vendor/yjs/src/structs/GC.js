import { AbstractStruct, addStructToIdSet } from './AbstractStruct.js'

export const structGCRefNumber = 0

/**
 * @private
 */
export class GC extends AbstractStruct {
  get deleted () {
    return true
  }

  /**
   * @param {Transaction} transaction
   * @param {number} _offset
   */
  integrate (transaction, _offset) {
    transaction.deleteSet.add(this.id.client, this.id.clock, this.length)
    addStructToIdSet(transaction.insertSet, this)
    transaction.doc.store.add(this)
  }

  /**
   * @param {UpdateEncoder} encoder
   * @param {number} offset
   * @param {number} offsetEnd
   */
  write (encoder, offset, offsetEnd) {
    encoder.writeInfo(structGCRefNumber)
    encoder.writeLen(this.length - offset - offsetEnd)
  }
}

/**
 * @type {false}
 */
GC.prototype.isItem = false
