const sliceMs = 15;

/** Runs action for each of items, key presses and everything else waiting get their turn after each 15 ms of it. */
export async function inSlices<T>(items: Iterable<T>, action: (item: T) => void): Promise<void> {
	let started = performance.now();
	for (const item of items) {
		if (performance.now() - started >= sliceMs) {
			await new Promise((resolve) => setImmediate(resolve));
			started = performance.now();
		}
		action(item);
	}
}
