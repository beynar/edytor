import * as encoding from './bin.js'
import * as decoding from './bin.js'

import { iterateStructs, findIndexSS } from './transaction-helpers.js'
import { UpdateEncoder } from './UpdateEncoder.js'

/**
 * Entries of `m` sorted by descending numeric key.
 * @template V
 * @param {Map<number, V>} m
 * @return {Array<[number, V]>}
 */
export const descEntries = m => Array.from(m.entries()).sort((a, b) => b[0] - a[0])

/**
 * @typedef {{ inserts: IdSet, deletes: IdSet }} ContentIds
 */

export class IdRange {
  /**
   * @param {number} clock
   * @param {number} len
   */
  constructor (clock, len) {
    /** @type {number} */
    this.clock = clock
    /** @type {number} */
    this.len = len
  }
}

export class IdRanges {
  /**
   * @param {Array<IdRange>} ids
   */
  constructor (ids) {
    this.sorted = false
    /**
     * A typical use-case for IdSet is to append data. We heavily optimize this case by allowing the
     * last item to be mutated if it isn't used currently.
     * This flag is true if the last item was exposed to the outside.
     */
    this._lastIsUsed = false
    /**
     * @private
     */
    this._ids = ids
  }

  copy () {
    const cpy = new IdRanges(this._ids.slice())
    cpy.sorted = this.sorted
    this._lastIsUsed = true
    return cpy
  }

  /**
   * @param {number} clock
   * @param {number} length
   */
  add (clock, length) {
    const last = this._ids[this._ids.length - 1]
    if (last != null && last.clock + last.len === clock) {
      if (this._lastIsUsed) {
        this._ids[this._ids.length - 1] = new IdRange(last.clock, last.len + length)
        this._lastIsUsed = false
      } else {
        this._ids[this._ids.length - 1].len += length
      }
    } else {
      this.sorted = false
      this._ids.push(new IdRange(clock, length))
    }
  }

  /**
   * Return the list of immutable id ranges, sorted and merged.
   */
  getIds () {
    const ids = this._ids
    this._lastIsUsed = true
    if (!this.sorted) {
      this.sorted = true
      ids.sort((a, b) => a.clock - b.clock)
      // merge items without filtering or splicing the array
      // i is the current pointer
      // j refers to the current insert position for the pointed item
      // try to merge dels[i] into dels[j-1] or set dels[j]=dels[i]
      let i, j
      for (i = 1, j = 1; i < ids.length; i++) {
        const left = ids[j - 1]
        const right = ids[i]
        if (left.clock + left.len >= right.clock) {
          const r = right.clock + right.len - left.clock
          if (left.len < r) {
            ids[j - 1] = new IdRange(left.clock, r)
          }
        } else if (left.len === 0) {
          ids[j - 1] = right
        } else {
          if (j < i) {
            ids[j] = right
          }
          j++
        }
      }
      ids.length = ids[j - 1].len === 0 ? j - 1 : j
    }
    return ids
  }
}

export class IdSet {
  constructor () {
    /**
     * @type {Map<number,IdRanges>}
     */
    this.clients = new Map()
  }

  isEmpty () {
    return this.clients.size === 0
  }

  /**
   * @param {ID} id
   * @return {boolean}
   */
  hasId (id) {
    return this.has(id.client, id.clock)
  }

  /**
   * @param {number} client
   * @param {number} clock
   */
  has (client, clock) {
    const dr = this.clients.get(client)
    if (dr) {
      const ranges = dr.getIds()
      const i = findRangeStartInIdRanges(ranges, clock)
      return i !== null && ranges[i].clock <= clock
    }
    return false
  }

  /**
   * Whether any id in the range `[clock, clock+len)` of `client` is contained in this set.
   * Allocation-free (binary search).
   *
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   * @return {boolean}
   */
  intersects (client, clock, len) {
    const dr = this.clients.get(client)
    if (dr) {
      const ranges = dr.getIds()
      const index = findRangeStartInIdRanges(ranges, clock)
      return index !== null && ranges[index].clock < clock + len
    }
    return false
  }

  /**
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   */
  add (client, clock, len) {
    if (len === 0) return
    const idRanges = this.clients.get(client)
    if (idRanges) {
      idRanges.add(clock, len)
    } else {
      this.clients.set(client, new IdRanges([new IdRange(clock, len)]))
    }
  }

  /**
   * @param {number} client
   * @param {number} clock
   * @param {number} len
   */
  delete (client, clock, len) {
    _deleteRangeFromIdSet(this, client, clock, len)
  }

}

/**
 * @param {IdSet} set
 * @param {number} client
 * @param {number} clock
 * @param {number} len
 */
export const _deleteRangeFromIdSet = (set, client, clock, len) => {
  const dr = set.clients.get(client)
  if (!dr || len <= 0) return
  const ids = dr.getIds()
  let i = findRangeStartInIdRanges(ids, clock)
  if (i == null) return
  for (const end = clock + len; i < ids.length && ids[i].clock < end; i++) {
    const r = ids[i]
    const rEnd = r.clock + r.len
    if (r.clock < clock) {
      ids[i] = new IdRange(r.clock, clock - r.clock)
      if (end < rEnd) ids.splice(i + 1, 0, new IdRange(end, rEnd - end))
    } else if (end < rEnd) {
      ids[i] = new IdRange(end, rEnd - end)
    } else if (ids.length === 1) {
      set.clients.delete(client)
      return
    } else {
      ids.splice(i--, 1)
    }
  }
}

/**
 * Iterate over all structs that are mentioned by the IdSet.
 *
 * @param {Transaction} transaction
 * @param {IdSet} ds
 * @param {function(GC|Item):void} f
 *
 * @function
 */
export const iterateStructsByIdSet = (transaction, ds, f) =>
  ds.clients.forEach((idRanges, clientid) => {
    const ranges = idRanges.getIds()
    const structs = /** @type {Array<GC|Item>} */ (transaction.doc.store.clients.get(clientid))
    if (structs != null) {
      for (let i = 0; i < ranges.length; i++) {
        const del = ranges[i]
        iterateStructs(transaction, structs, del.clock, del.len, f)
      }
    }
  })

/**
 * Find the first range that contains clock or comes after clock.
 *
 * @param {Array<IdRange>} dis
 * @param {number} clock
 * @return {number|null}
 *
 * @private
 * @function
 */
export const findRangeStartInIdRanges = (dis, clock) => {
  let left = 0
  let right = dis.length - 1
  while (left <= right) {
    const midindex = (left + right) >> 1
    const mid = dis[midindex]
    const midclock = mid.clock
    if (midclock <= clock) {
      if (clock < midclock + mid.len) return midindex
      left = midindex + 1
    } else {
      right = midindex - 1
    }
  }
  return left < dis.length ? left : null
}

/**
 * @param {Array<IdSet>} idSets
 * @return {IdSet} A fresh IdSet
 */
export const mergeIdSets = idSets => {
  const merged = new IdSet()
  for (let dssI = 0; dssI < idSets.length; dssI++) {
    idSets[dssI].clients.forEach((rangesLeft, client) => {
      if (!merged.clients.has(client)) {
        // Write all missing keys from current ds and all following.
        // If merged already contains `client` current ds has already been added.
        const ids = rangesLeft.getIds().slice()
        for (let i = dssI + 1; i < idSets.length; i++) {
          const nextIds = idSets[i].clients.get(client)
          if (nextIds) {
            const next = nextIds.getIds()
            for (let j = 0; j < next.length; j++) ids.push(next[j])
          }
        }
        merged.clients.set(client, new IdRanges(ids))
      }
    })
  }
  return merged
}

/**
 * @param {IdSet} dest
 * @param {IdSet} src
 */
const _insertIntoIdSet = (dest, src) => {
  src.clients.forEach((srcRanges, client) => {
    const targetRanges = dest.clients.get(client)
    if (targetRanges) {
      const dst = targetRanges.getIds()
      const add = srcRanges.getIds()
      for (let j = 0; j < add.length; j++) dst.push(add[j])
      targetRanges.sorted = false
    } else {
      // order first
      srcRanges.getIds()
      dest.clients.set(client, /** @type {any} */ (srcRanges.copy()))
    }
  })
}

/**
 * @param {IdSet} dest
 * @param {IdSet} src
 */
export const insertIntoIdSet = _insertIntoIdSet

/**
 * @todo rename to excludeIdSet
 *
 * Remove all ranges from `exclude` from `ds`. The result is a fresh IdSet containing all ranges from `idSet` that are not
 * in `exclude`.
 *
 * @param {IdSet} set
 * @param {IdSet} exclude
 * @return {IdSet}
 */
export const _diffSet = (set, exclude) => {
  const res = new IdSet()
  set.clients.forEach((sr, client) => {
    const er = exclude.clients.get(client)
    const a = sr.getIds()
    if (er == null) {
      if (a.length > 0) res.clients.set(client, new IdRanges(a.slice()))
      return
    }
    const b = er.getIds()
    /** @type {Array<IdRange>} */
    const out = []
    let i = 0; let j = 0; let cur = a[0]
    while (cur != null && j < b.length) {
      const e = b[j]; const cEnd = cur.clock + cur.len; const eEnd = e.clock + e.len
      if (cEnd <= e.clock) {
        if (cur.len > 0) out.push(cur)
        cur = a[++i]
      } else if (eEnd <= cur.clock) {
        j++
      } else {
        if (cur.clock < e.clock) out.push(new IdRange(cur.clock, e.clock - cur.clock))
        if (eEnd < cEnd) {
          cur = new IdRange(eEnd, cEnd - eEnd)
          j++
        } else {
          cur = a[++i]
        }
      }
    }
    if (cur != null) out.push(cur)
    while (++i < a.length) out.push(a[i])
    if (out.length > 0) res.clients.set(client, new IdRanges(out))
  })
  return res
}

/**
 * Remove all ranges from `exclude` from `idSet`. The result is a fresh IdSet containing all ranges from `idSet` that are not
 * in `exclude`.
 *
 * @type {(idSet: IdSet, exclude: IdSet) => IdSet}
 */
export const diffIdSet = _diffSet

/**
 * @param {IdSet} setA
 * @param {IdSet} setB
 * @return {IdSet}
 */
export const _intersectSets = (setA, setB) => {
  const res = new IdSet()
  setA.clients.forEach((ar, client) => {
    const br = setB.clients.get(client)
    if (br == null) return
    const a = ar.getIds(); const b = br.getIds()
    /** @type {Array<IdRange>} */
    const out = []
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
      const ra = a[i]; const rb = b[j]
      const c = Math.max(ra.clock, rb.clock)
      const aEnd = ra.clock + ra.len; const bEnd = rb.clock + rb.len
      const len = Math.min(aEnd, bEnd) - c
      if (len > 0) out.push(new IdRange(c, len))
      if (aEnd < bEnd) i++; else j++
    }
    if (out.length > 0) res.clients.set(client, new IdRanges(out))
  })
  return res
}

export const intersectSets = _intersectSets

export const createIdSet = () => new IdSet()

/**
 * @param {StructStore} ss
 * @return {IdSet}
 *
 * @private
 * @function
 */
export const createDeleteSetFromStructStore = ss => {
  const ds = createIdSet()
  ss.clients.forEach((structs, client) => {
    /**
     * @type {Array<IdRange>}
     */
    const dsitems = []
    for (let i = 0; i < structs.length; i++) {
      const struct = structs[i]
      if (struct.removed) { // YP20: a held item is not deleted
        const clock = struct.id.clock
        let len = struct.length
        if (i + 1 < structs.length) {
          for (let next = structs[i + 1]; i + 1 < structs.length && next.removed; next = structs[++i + 1]) {
            len += next.length
          }
        }
        dsitems.push(new IdRange(clock, len))
      }
    }
    if (dsitems.length > 0) {
      ds.clients.set(client, new IdRanges(dsitems))
    }
  })
  return ds
}

/**
 * @param {IdSetEncoder} encoder
 * @param {IdSet} idSet
 *
 * @private
 * @function
 */
export const writeIdSet = (encoder, idSet) => {
  encoding.writeVarUint(encoder.restEncoder, idSet.clients.size)
  for (const [client, _idRanges] of descEntries(idSet.clients)) {
    const idRanges = _idRanges.getIds()
    encoder.resetIdSetCurVal()
    encoder.writeDsClient(client)
    const len = idRanges.length
    encoding.writeVarUint(encoder.restEncoder, len)
    for (let i = 0; i < len; i++) {
      const item = idRanges[i]
      encoder.writeIdSetClock(item.clock)
      encoder.writeIdSetLen(item.len)
    }
  }
}

/**
 * @param {IdSetDecoder} decoder
 * @return {IdSet}
 *
 * @private
 * @function
 */
export const readIdSet = decoder => {
  const ds = new IdSet()
  const numClients = decoding.readVarUint(decoder.restDecoder)
  for (let i = 0; i < numClients; i++) {
    decoder.resetDsCurVal()
    const client = decoder.readDsClient() // YP26
    const numberOfDeletes = decoding.readVarUint(decoder.restDecoder)
    if (numberOfDeletes > 0) {
      /**
       * @type {Array<IdRange>}
       */
      const dsRanges = []
      for (let i = 0; i < numberOfDeletes; i++) {
        dsRanges.push(new IdRange(decoder.readDsClock(), decoder.readDsLen()))
      }
      ds.clients.set(client, new IdRanges(dsRanges))
    }
  }
  return ds
}

/**
 * @todo YDecoder also contains references to String and other Decoders. Would make sense to exchange YDecoder.toUint8Array for YDecoder.DsToUint8Array()..
 */

/**
 * @param {IdSetDecoder} decoder
 * @param {Transaction} transaction
 * @param {StructStore} store
 * @return {Uint8Array<ArrayBuffer>|null} Returns a v2 update containing all deletes that couldn't be applied yet; or null if all deletes were applied successfully.
 *
 * @private
 * @function
 */
export const readAndApplyDeleteSet = (decoder, transaction, store) => {
  const unappliedDS = new IdSet()
  const ds = readIdSet(decoder)
  ds.clients.forEach((dr, client) => {
    const structs = store.clients.get(client) || []
    const state = store.getClock(client)
    for (const { clock, len } of dr.getIds()) {
      const clockEnd = clock + len
      if (clock >= state) {
        unappliedDS.add(client, clock, len)
        continue
      }
      if (state < clockEnd) unappliedDS.add(client, state, clockEnd - state)
      let index = findIndexSS(structs, clock)
      let struct = structs[index]
      if (!struct.removed && struct.id.clock < clock && struct.isItem) {
        structs.splice(++index, 0, /** @type {Item} */ (struct).split(transaction, clock - struct.id.clock))
      }
      while (index < structs.length && (struct = structs[index++]).id.clock < clockEnd) {
        if (struct.removed) continue
        if (struct.isItem) {
          if (clockEnd < struct.id.clock + struct.length) {
            structs.splice(index, 0, /** @type {Item} */ (struct).split(transaction, clockEnd - struct.id.clock))
          }
          struct.delete(transaction)
        } else {
          const c = Math.max(struct.id.clock, clock)
          unappliedDS.add(client, c, Math.min(struct.length, clockEnd - c))
        }
      }
    }
  })
  if (unappliedDS.clients.size > 0) {
    const out = new UpdateEncoder()
    encoding.writeVarUint(out.restEncoder, 0)
    writeIdSet(out, unappliedDS)
    return out.toUint8Array()
  }
  return null
}
