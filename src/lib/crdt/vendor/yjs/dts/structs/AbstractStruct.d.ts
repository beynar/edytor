export class AbstractStruct {
    /**
     * @param {ID} id
     * @param {number} length
     */
    constructor(id: ID, length: number);
    id: import("../utils/ID.js").ID;
    length: number;
    /**
     * Whether the engine deleted this struct (YP20: an item can be hidden without
     * being removed; a GC struct is removed, a Skip is not).
     *
     * @type {boolean}
     */
    get removed(): boolean;
    /** @param {Transaction} _transaction */
    delete(_transaction: Transaction): void;
    /**
     * Merge this struct with the item to the right.
     * @param {GC|Item|Skip} right
     * @return {boolean} whether this merged with right
     */
    mergeWith(right: GC | Item | Skip): boolean;
    /**
     * @param {number} diff
     * @return {GC|Item|Skip}
     */
    splice(diff: number): GC | Item | Skip;
}
export function addStructToIdSet(idSet: IdSet, struct: AbstractStruct): void;
