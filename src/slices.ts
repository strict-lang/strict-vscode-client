const sliceMs = 15;
const itemsAtOnce = 50;

/** What action gives for each of items in their order, many at once: read one after another 1,600 files take seconds while the
 * disk is busy. */
export async function manyAtOnce<T, R>(items: T[], action: (item: T) => Promise<R>): Promise<R[]> {
	const found: R[] = [];
	for (let start = 0; start < items.length; start += itemsAtOnce) {
		found.push(...await Promise.all(items.slice(start, start + itemsAtOnce).map(action)));
	}
	return found;
}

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

/** Runs action at once, calls in the next ms after a run share one run at their end. */
export function atMostEvery(ms: number, action: () => void): () => void {
	let ran = -Infinity;
	let waiting: ReturnType<typeof setTimeout> | undefined;
	const run = () => {
		waiting = undefined;
		ran = performance.now();
		action();
	};
	return () => {
		const wait = ran + ms - performance.now();
		if (wait <= 0 && !waiting) {
			run();
		} else {
			waiting ??= setTimeout(run, Math.max(0, wait));
		}
	};
}
