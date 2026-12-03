import { createID } from '../utils/ID.js'

export class AbstractStruct {
  /**
   * @param {ID} id
   * @param {number} length
   */
  constructor (id, length) {
    this.id = id
    this.length = length
  }

  /**
   * Whether the engine deleted this struct (YP20: an item can be hidden without
   * being removed; a GC struct is removed, a Skip is not).
   *
   * @type {boolean}
   */
  get removed () {
    return /** @type {any} */ (this).deleted
  }

  /** @param {Transaction} _transaction */
  delete (_transaction) {}

  /**
   * Merge this struct with the item to the right.
   * @param {GC|Item|Skip} right
   * @return {boolean} whether this merged with right
   */
  mergeWith (right) {
    if (this.constructor !== right.constructor) return false
    this.length += right.length
    return true
  }

  /**
   * @param {number} diff
   * @return {GC|Item|Skip}
   */
  splice (diff) {
    const other = new /** @type {any} */ (this.constructor)(createID(this.id.client, this.id.clock + diff), this.length - diff)
    this.length = diff
    return other
  }
}

/**
 * @param {IdSet} idSet
 * @param {AbstractStruct} struct
 *
 * @private
 * @function
 */
export const addStructToIdSet = (idSet, struct) => idSet.add(struct.id.client, struct.id.clock, struct.length)
