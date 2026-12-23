import * as assert from 'assert';
import { CompilerWatch } from '../../compilerWatch';

suite('compiler watch', () => {
	const watched = () => {
		const stamps: Record<string, string | undefined> = { strict: 'old', other: 'other' };
		const clock = { ms: 0 };
		const watch = new CompilerWatch((root) => stamps[root], () => clock.ms);
		const look = (seconds: number, found: string | undefined) => {
			clock.ms = seconds * 1000;
			watch.look(found);
			return [watch.root, watch.isReplaced, watch.version];
		};
		return { stamps, look };
	};

	test('a strict that is replaced stays in use until the new one is complete', () => {
		const { stamps, look } = watched();
		assert.deepStrictEqual(look(0, 'strict'), ['strict', false, 0]);
		assert.deepStrictEqual(look(2, 'strict'), ['strict', false, 0]);
		stamps.strict = undefined;
		assert.deepStrictEqual(look(4, 'other'), ['strict', true, 0]);
		stamps.strict = 'half';
		assert.deepStrictEqual(look(6, 'strict'), ['strict', true, 0]);
		stamps.strict = 'new';
		assert.deepStrictEqual(look(8, 'strict'), ['strict', true, 0]);
		assert.deepStrictEqual(look(10, 'strict'), ['strict', false, 1]);
		assert.deepStrictEqual(look(12, 'strict'), ['strict', false, 1]);
	});

	test('a strict missing for a minute is gone, a newer one elsewhere is used at once', () => {
		const { stamps, look } = watched();
		look(0, 'strict');
		stamps.strict = undefined;
		assert.deepStrictEqual(look(2, 'other'), ['strict', true, 0]);
		assert.deepStrictEqual(look(63, 'other'), ['other', false, 1]);
		stamps.strict = 'newest';
		assert.deepStrictEqual(look(65, 'strict'), ['strict', false, 2]);
	});

	test('a strict coming to a computer without one is new', () => {
		const { look } = watched();
		assert.deepStrictEqual(look(0, undefined), [undefined, false, 0]);
		assert.deepStrictEqual(look(2, 'strict'), ['strict', false, 1]);
	});
});
