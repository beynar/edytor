export const structGCRefNumber: 0;
/**
 * @private
 */
export class GC extends AbstractStruct {
    get deleted(): boolean;
    /**
     * @param {Transaction} transaction
     * @param {number} _offset
     */
    integrate(transaction: Transaction, _offset: number): void;
    /**
     * @param {UpdateEncoder} encoder
     * @param {number} offset
     * @param {number} offsetEnd
     */
    write(encoder: UpdateEncoder, offset: number, offsetEnd: number): void;
    /**
     * @type {false}
     */
    isItem: false;
}
import { AbstractStruct } from './AbstractStruct.js';
