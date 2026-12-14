/** Reference history. Each caller explicitly cuts capture between commands.
 * No document snapshots or production undo stacks enter this model. */
export class Steps<T> {
	readonly active: T[] = [];
	private readonly undone: T[] = [];
	private floor = 0;
	constructor(private readonly limit = Infinity) {}
	push(step: T) {
		this.active.push(step);
		this.floor = Math.max(this.floor, this.active.length - this.limit);
		this.undone.length = 0;
	}
	undo() {
		if (this.active.length === this.floor) return false;
		this.undone.push(this.active.pop()!);
		return true;
	}
	redo() {
		if (!this.undone.length) return false;
		this.active.push(this.undone.pop()!);
		return true;
	}
}
