import * as assert from 'assert';
import { inSlices, manyAtOnce } from '../../slices';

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

	test('files are read many at once in order, one after another a busy disk took 5 s for a rename', async () => {
		const files = Array.from({ length: 500 }, (_, index) => index);
		const started = performance.now();
		const read = await manyAtOnce(files, async (file) => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			return file * 2;
		});
		assert.deepStrictEqual(read, files.map((file) => file * 2));
		const took = performance.now() - started;
		assert.ok(took < 1500, `500 files of 5 ms took ${Math.round(took)} ms`);
	});
});
