import * as assert from 'assert';
import { inSlices } from '../../slices';

suite('slices', () => {
	test('other work runs between the items, none is lost or out of order', async () => {
		let others = 0;
		const other = setInterval(() => others++, 1);
		const done: number[] = [];
		await inSlices([1, 2, 3, 4, 5, 6, 7, 8], (item) => {
			for (const started = performance.now(); performance.now() - started < 10;) { /* works */ }
			done.push(item);
		});
		clearInterval(other);
		assert.deepStrictEqual(done, [1, 2, 3, 4, 5, 6, 7, 8]);
		assert.ok(others >= 3, `other work ran ${others} times in 80 ms`);
	});
});
