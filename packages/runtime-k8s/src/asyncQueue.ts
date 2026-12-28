/** Single-consumer async queue: producers push, one `for await` loop drains until `end()` or `fail()`. */
export class AsyncQueue<T> implements AsyncIterable<T> {
	private items: T[] = [];
	private waiter: PromiseWithResolvers<void> | undefined;
	private finished = false;
	private error: Error | undefined;

	push(item: T): void {
		if (this.finished) return;
		this.items.push(item);
		this.waiter?.resolve();
	}

	end(): void {
		this.finished = true;
		this.waiter?.resolve();
	}

	fail(error: Error): void {
		this.error = error;
		this.finished = true;
		this.waiter?.resolve();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		for (;;) {
			const next = this.items.shift();
			if (next !== undefined) {
				yield next;
				continue;
			}
			if (this.error) throw this.error;
			if (this.finished) return;
			this.waiter = Promise.withResolvers<void>();
			await this.waiter.promise;
			this.waiter = undefined;
		}
	}
}
