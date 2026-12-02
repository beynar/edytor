export const structSkipRefNumber: 10;
/**
 * @private
 */
export class Skip extends AbstractStruct {
    get deleted(): boolean;
    /**
     * @param {Transaction} transaction
     * @param {number} _offset
     */
    integrate(transaction: Transaction, _offset: number): void;
    /**
     * @param {UpdateEncoder} encoder
     * @param {number} offset
     */
    write(encoder: UpdateEncoder, offset: number): void;
    /**
     * @type {false}
     */
    isItem: false;
}
import { AbstractStruct } from './AbstractStruct.js';
