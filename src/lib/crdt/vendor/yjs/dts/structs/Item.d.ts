export function followRedone(store: StructStore, id: ID): {
    item: Item;
    diff: number;
};
/**
 * Abstract class that represents any content.
 */
export class Item extends AbstractStruct {
    /**
     * @param {ID} id
     * @param {Item | null} left
     * @param {ID | null} origin
     * @param {Item | null} right
     * @param {ID | null} rightOrigin
     * @param {YNode|ID|string|null} parent Is a type if integrated, is null if it is possible to copy parent from left or right, is ID before integration to search for it, is string if child of top-level-parent
     * @param {string | null} parentSub
     * @param {AbstractContent} content
     */
    constructor(id: ID, left: Item | null, origin: ID | null, right: Item | null, rightOrigin: ID | null, parent: YNode | ID | string | null, parentSub: string | null, content: AbstractContent);
    /**
     * The item that was originally to the left of this item.
     * @type {ID | null}
     */
    origin: ID | null;
    /**
     * The item that is currently to the left of this item.
     * @type {Item | null}
     */
    left: Item | null;
    /**
     * The item that is currently to the right of this item.
     * @type {Item | null}
     */
    right: Item | null;
    /**
     * The item that was originally to the right of this item.
     * @type {ID | null}
     */
    rightOrigin: ID | null;
    /**
     * @type {YNode|ID|string|null}
     */
    parent: YNode | ID | string | null;
    /**
     * If the parent refers to this item with some kind of key (e.g. YMap, the
     * key is specified here. The key is then used to refer to the list in which
     * to insert this item. If `parentSub = null` type._start is the list in
     * which to insert to. Otherwise it is `parent._map`.
     * @type {String | null}
     */
    parentSub: string | null;
    /**
     * If this type's effect is redone this type refers to the type that undid
     * this operation.
     * @type {ID | null}
     */
    redone: ID | null;
    /**
     * @type {AbstractContent}
     */
    content: AbstractContent;
    /**
     * bit1: keep
     * bit2: countable
     * bit3: deleted
     * bit4: mark - mark node as fast-search-marker
     * @type {number} byte
     */
    info: number;
    holds: number;
    /** @type {Array<Item>|null} */
    movers: Array<Item> | null;
    /** @type {boolean} */
    set marker(isMarked: boolean);
    get marker(): boolean;
    set keep(doKeep: boolean);
    get keep(): boolean;
    get countable(): boolean;
    get deleted(): boolean;
    get gone(): boolean;
    /** @type {Item|null} */
    get mover(): Item | null;
    markDeleted(): void;
    /**
     * @param {Transaction} transaction
     * @param {number} _offset
     */
    integrate(transaction: Transaction, _offset: number): void;
    /**
     * Computes the last content address of this Item.
     */
    get lastId(): ID;
    /**
     * Try to merge two items
     *
     * @param {Item} right
     * @return {boolean}
     */
    mergeWith(right: Item): boolean;
    /**
     * @param {Transaction} tr
     * @param {boolean} parentGCd
     */
    gc(tr: Transaction, parentGCd: boolean): void;
    /**
     * Split this into two items
     * @param {Transaction?} transaction
     * @param {number} diff
     * @return {Item}
     */
    split(transaction: Transaction | null, diff: number): Item;
    /**
     * Transform the properties of this type to binary and write it to an
     * BinaryEncoder.
     *
     * This is called when this Item is sent to a remote peer.
     *
     * @param {UpdateEncoder} encoder The encoder to write data to.
     * @param {number} offset
     * @param {number} offsetEnd
     */
    write(encoder: UpdateEncoder, offset: number, offsetEnd: number): void;
    /** @type {true} */
    isItem: true;
}
export class AbstractContent {
    /** @return {number} */
    getLength(): number;
    /** @return {Array<any>} */
    getContent(): Array<any>;
    /** @return {boolean} */
    isCountable(): boolean;
    /** @param {number} _offset @return {AbstractContent} */
    splice(_offset: number): AbstractContent;
    /** @param {AbstractContent} _right @return {boolean} */
    mergeWith(_right: AbstractContent): boolean;
    /** @param {Transaction} _transaction @param {Item} _item */
    integrate(_transaction: Transaction, _item: Item): void;
    /** @param {Transaction} _transaction @param {Item} [_item] */
    delete(_transaction: Transaction, _item?: Item): void;
    /** @param {Transaction} _transaction */
    gc(_transaction: Transaction): void;
}
export class ContentAny extends AbstractContent {
    /** @param {Array<any>} arr */
    constructor(arr: Array<any>);
    /** @type {Array<any>} */
    arr: Array<any>;
    copy(): ContentAny;
    /** @param {number} offset */
    splice(offset: number): ContentAny;
    /** @param {ContentAny} right */
    mergeWith(right: ContentAny): boolean;
    /** @param {UpdateEncoder} encoder @param {number} offset @param {number} offsetEnd */
    write(encoder: UpdateEncoder, offset: number, offsetEnd: number): void;
    /** @return {8} */
    getRef(): 8;
}
export class ContentBinary extends AbstractContent {
    /** @param {Uint8Array} content */
    constructor(content: Uint8Array);
    content: Uint8Array<ArrayBufferLike>;
    getContent(): Uint8Array<ArrayBufferLike>[];
    copy(): ContentBinary;
    /** @param {UpdateEncoder} encoder */
    write(encoder: UpdateEncoder): void;
    /** @return {3} */
    getRef(): 3;
}
export class ContentDeleted extends AbstractContent {
    /** @param {number} len @param {number} [cls] */
    constructor(len: number, cls?: number);
    len: number;
    /** @type {number|undefined} */
    cls: number | undefined;
    copy(): ContentDeleted;
    /** @param {number} offset */
    splice(offset: number): ContentDeleted;
    /** @param {ContentDeleted} right */
    mergeWith(right: ContentDeleted): boolean;
    /** @param {UpdateEncoder} encoder @param {number} offset @param {number} offsetEnd */
    write(encoder: UpdateEncoder, offset: number, offsetEnd: number): void;
    /** @return {1|13} */
    getRef(): 1 | 13;
}
/**
 * A hold record: one unit per held id range (`client, clock, len`). While the
 * record is live, the items it names read as deleted; deleting the record
 * shows them again (an undo), unless another live record holds them. A record
 * integrates at once; what it names that has not arrived takes its hold when
 * it does (`applyPending`).
 */
export class ContentHold extends AbstractContent {
    /** @param {Array<number>} ids */
    constructor(ids: Array<number>);
    ids: number[];
    getContent(): number[][];
    copy(): ContentHold;
    /** @param {number} offset */
    splice(offset: number): ContentHold;
    /** @param {ContentHold} right */
    mergeWith(right: ContentHold): boolean;
    /** @param {Transaction} transaction @param {Item} item */
    delete(transaction: Transaction, item: Item): void;
    /** @param {UpdateEncoder} encoder @param {number} offset @param {number} offsetEnd */
    write(encoder: UpdateEncoder, offset: number, offsetEnd: number): void;
    /** @return {11} */
    getRef(): 11;
}
export function hideIds(tr: Transaction, ids: Array<number>): void;
export function unhide(tr: Transaction): void;
export function applyPending(tr: Transaction, clients: Array<number>): void;
/**
 * A move record: one countable unit at its destination, naming the units
 * it moves (`client, clock, len` ranges, in the order they show) with a
 * Lamport `priority`, a `side` (`0`: it stands after what precedes it,
 * `1`: before what follows it — its sort class among the items of one
 * origin, `markClass`), and for the sort of two records at one origin
 * (`utils/marks.js` `sourceOrder`) the chain of units it stands at (`at`:
 * the home slots from the root sequence down to that unit, else the first
 * unit it names) and its `part` there. While the record is live, each named unit shows at
 * the record that wins its movers and is hidden at home; deleting the
 * record (an undo) hands the unit to the next record, else home. A record
 * waits for the units it names as an item waits for its origin
 * (`getMissing`), so two records at one origin sort by their units' home
 * order on every replica (`sourceOrder`). Immutable once written, so
 * replicas converge in any order. The record's item is the one integrating
 * or deleting it (it is what the units' `movers` hold).
 */
export class ContentMove extends AbstractContent {
    /**
     * @param {number} priority
     * @param {number} side
     * @param {Array<number>} ids
     * @param {number} [part]
     * @param {Array<ID>|null} [at]
     */
    constructor(priority: number, side: number, ids: Array<number>, part?: number, at?: Array<ID> | null);
    priority: number;
    side: number;
    ids: number[];
    part: number;
    at: ID[] | null;
    getContent(): this[];
    copy(): ContentMove;
    /** @param {Transaction} transaction @param {Item} item */
    delete(transaction: Transaction, item: Item): void;
    /** @param {UpdateEncoder} encoder */
    write(encoder: UpdateEncoder): void;
    /** @return {12} */
    getRef(): 12;
}
export function readFormatValue(decoder: UpdateDecoder, key: string, id: ID): any;
export class ContentFormat extends AbstractContent {
    /** @param {string} key @param {Object} value */
    constructor(key: string, value: Object);
    key: string;
    value: Object;
    copy(): ContentFormat;
    /** @param {UpdateEncoder} encoder @param {number} _offset @param {number} _offsetEnd @param {Item} [item] */
    write(encoder: UpdateEncoder, _offset: number, _offsetEnd: number, item?: Item): void;
    /** @return {6} */
    getRef(): 6;
}
export class ContentString extends AbstractContent {
    /** @param {string} str */
    constructor(str: string);
    /** @type {string} */
    str: string;
    getContent(): string[];
    copy(): ContentString;
    /**
     * @param {number} offset
     * @return {ContentString}
     */
    splice(offset: number): ContentString;
    /** @param {ContentString} right */
    mergeWith(right: ContentString): boolean;
    /** @param {UpdateEncoder} encoder @param {number} offset @param {number} offsetEnd */
    write(encoder: UpdateEncoder, offset: number, offsetEnd: number): void;
    /** @return {4} */
    getRef(): 4;
}
export const YArrayRefID: 0;
export const YMapRefID: 1;
export const YTextRefID: 2;
export const YXmlElementRefID: 3;
export const YXmlFragmentRefID: 4;
export const YXmlHookRefID: 5;
export const YXmlTextRefID: 6;
export class ContentType extends AbstractContent {
    /** @param {import('../ynode.js').YNode} type */
    constructor(type: import("../ynode.js").YNode);
    /** @type {import('../ynode.js').YNode} */
    type: import("../ynode.js").YNode;
    getContent(): import("../ynode.js").YNode[];
    copy(): ContentType;
    /** @param {Transaction} transaction */
    delete(transaction: Transaction): void;
    /** @param {UpdateEncoder} encoder */
    write(encoder: UpdateEncoder): void;
    /** @return {7} */
    getRef(): 7;
}
import { ID } from '../utils/ID.js';
import { AbstractStruct } from '../structs/AbstractStruct.js';
