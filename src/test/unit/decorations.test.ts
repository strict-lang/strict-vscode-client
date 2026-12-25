import * as assert from 'assert';
import {
	formatCoverageHover, formatInlineFailure, formatInlineSlow, formatInlineValue, isSlow, lineCoverageMarks, LineCoverageMark,
	remember, slowestTests, testRule, TimingHistory
} from '../../scrunchModel';
import { discoverStrictTests } from '../../scrunchDiscover';

suite('decorations', () => {
	test('a too slow line and a test that was not judged are neither a pass nor a failure', () => {
		const methods = discoverStrictTests(['Add(first Number, second Number) Number', '\tAdder.Add(1, 2) is 4',
			'\tAdder.Add(2, 2) is 4', '\tAdder.Add(3, 2) is 4', '\tfirst + second'].join('\n'));
		const results = new Map<number, { lineNumber: number; state: number; methodName: string; message?: string }>([
			[1, { lineNumber: 1, state: 1, methodName: 'Add' }],
			[2, { lineNumber: 2, state: 2, methodName: 'Add', message: 'Test too slow: Adder.Add(2, 2) is 4' }],
			[3, { lineNumber: 3, state: 3, methodName: 'Add', message: 'Not judged: a test stopped before this one' }]
		]);
		const marks = lineCoverageMarks(methods, results, new Set());
		const at = (line: number) => marks.find((mark) => mark.lineNumber === line && mark.kind === 'test');
		assert.deepStrictEqual([at(1)?.failed, at(1)?.open, at(2)?.failed, at(2)?.open, at(3)?.failed, at(3)?.open],
			[false, false, false, true, false, true]);
		assert.ok(formatCoverageHover(at(2)!).includes('Test too slow'));
		assert.strictEqual(marks.find((mark) => mark.kind === 'status')?.open, true);
	});

	test('coverage hover is duration, not a run-tests prompt', () => {
		const mark: LineCoverageMark = {
			lineNumber: 2,
			failed: false,
			kind: 'coverage',
			tests: [],
			durationMs: 0.04
		};
		const hover = formatCoverageHover(mark);
		assert.strictEqual(hover, '40us');
		assert.ok(!hover.includes('Click to run'));
		assert.ok(!hover.includes('right click'));
	});

	test('failed status hover shows the human error, not a type path', () => {
		const hover = formatCoverageHover({
			lineNumber: 1,
			failed: true,
			kind: 'status',
			tests: [],
			message: 'Cannot call body on trait method: TextWriter.Write is a trait method and has no implementation'
		});
		assert.ok(hover.includes('Cannot call body on trait method'));
		assert.ok(!hover.includes('Click to run'));
	});

	test('slow marker on tests and method headers from the threshold on, never on failures or implementation lines', () => {
		const timed = { lineNumber: 2, state: 1, durationMs: 238 };
		const mark = (lineNumber: number, kind: 'status' | 'coverage', durationMs: number, failed = false): LineCoverageMark =>
			({ lineNumber, failed, kind, tests: [timed], durationMs });
		assert.strictEqual(formatInlineSlow(mark(2, 'coverage', 238), 10), 'slow: 238ms');
		assert.strictEqual(formatInlineSlow(mark(1, 'status', 238), 10), 'slow: 238ms');
		assert.strictEqual(formatInlineSlow(mark(3, 'coverage', 238), 10), undefined);
		assert.strictEqual(formatInlineSlow(mark(2, 'coverage', 9.9), 10), undefined);
		assert.strictEqual(formatInlineSlow(mark(2, 'coverage', 238, true), 10), undefined);
	});

	test('inline value is how often a line ran unless once outside loops and ifs, with a value the code does not show, no true result', () => {
		const value = (hits: number, line: string, name?: string, assigned?: string) =>
			formatInlineValue({ file: 'A.strict', line: 3, hits, name, value: assigned }, line);
		assert.deepStrictEqual([value(6, '\tmutable first = numbers.First', 'first', '1'),
			value(6, '\tmutable first = 1', 'first', '1'), value(1, '\t\treturn "Fizz"'), value(1, '\tnumber to Text'),
			value(1, '\tif number % 3 is 0'), value(1, '\tnext = Next(2)', 'next', '3'), value(1, '\ta + b', '5 + 3', '8'),
			value(1, '\tover or ready', 'false or true', 'true'), value(1, '\tended = over', 'ended', 'true'), value(11, '\tfor 19')],
			['6 times, first = 1', '6 times', '1 time', '', '1 time', 'next = 3', '5 + 3 = 8', '', 'ended = true', '11 times']);
	});

	test('inline values that differ between hits follow the count, cut after 100 characters', () => {
		const value = (each: string) => formatInlineValue({ file: 'A.strict', line: 3, hits: 7, each },
			'\tended = packed.Fits(upcoming) is false');
		assert.deepStrictEqual([value('false, true, true'), value('BlockGrid((0, 0, '.repeat(10))],
			['7 times: false, true, true', `7 times: ${'BlockGrid((0, 0, '.repeat(10)}`.slice(0, 100) + '…']);
	});
	test('expression traces show constructor values and whether nested returns ran', () => {
		assert.strictEqual(formatInlineValue({ file: 'AtlasRegion.strict', line: 15, hits: 13,
			name: 'Size(metrics(6), metrics(7))', value: 'Size(Width = 140, Height = 140)' },
			'\tSize(metrics(6), metrics(7))'), '13 times: Size(Width = 140, Height = 140)');
		const methods = discoverStrictTests('Valid Boolean\n\tSample.Valid\n\tif width < 0\n\t\treturn false\n\ttrue');
		const marks = lineCoverageMarks(methods, new Map([[1, { lineNumber: 1, state: 1, methodName: 'Valid' }]]), new Set(),
			new Map(), new Map([[2, { file: 'Region.strict', line: 2, hits: 12 }]]));
		const returned = marks.find((mark) => mark.lineNumber === 3)?.value;
		assert.ok(returned);
		assert.strictEqual(formatInlineValue(returned, '\t\treturn false'), '0 times');
		assert.strictEqual(formatInlineValue({ file: 'Region.strict', line: 3, hits: 2, name: 'false', value: 'false' },
			'\t\treturn false'), '2 times: false');
	});

	test('hover shows all values of a line, also those cut after it', () => {
		const each = 'BlockGrid((0, 0, '.repeat(10);
		assert.strictEqual(formatCoverageHover({ lineNumber: 3, failed: false, kind: 'coverage', tests: [],
			value: { file: 'A.strict', line: 3, hits: 7, each } }), `Ran 7 times: ${each}`);
	});

	test('test time rule asks for slow from 200 ms, native from 500 ms and no slow under 10 ms', () => {
		assert.deepStrictEqual([testRule('Add(a Number) Number', 250), testRule('Add(a Number) Number', 50),
			testRule('Loaded(path Text) Moss slow', 917), testRule('Loaded(path Text) Moss slow', 1500),
			testRule('Loaded(path Text) Moss slow', 4), testRule('Loaded(path Text) Moss slow', 80),
			testRule('Generated(model Text) Numbers native', 239000),
			testRule('Step(a Number) Number exact', 250),
			testRule('Step(a Number) Number slow exact', 917),
			testRule('Step(a Number) Number native exact', 239000)],
			['250ms: mark the method slow', undefined, '917ms: from 500 ms on mark the method native',
				'1.5s: over 1 s, mark the method native', '4.0ms: under 10 ms, remove slow unless it does file, process or network IO',
				undefined, undefined, '250ms: mark the method slow', '917ms: from 500 ms on mark the method native', undefined]);
	});

	test('slow marker tells the time before a slowdown', () => {
		assert.strictEqual(formatInlineSlow({ lineNumber: 2, failed: false, kind: 'coverage',
			tests: [{ lineNumber: 2, state: 1 }], durationMs: 238, previousMs: 12 }, 10), 'slow: 238ms (was 12ms)');
	});

	test('a cached result is never slow, its remembered time is from an earlier run like a busy startup', () => {
		const cached = { lineNumber: 2, state: 1, durationMs: 238, cached: true };
		assert.strictEqual(formatInlineSlow({ lineNumber: 2, failed: false, kind: 'test', tests: [cached], durationMs: 238 }, 10),
			undefined);
		assert.deepStrictEqual([isSlow(cached, 10), isSlow({ ...cached, cached: undefined }, 10)], [false, true]);
	});

	test('remember gives a cached pass its last time and marks a run more than twice as slow from the threshold on', () => {
		const history: TimingHistory = {};
		const pass = (durationMs?: number, cached?: boolean) => ({ lineNumber: 2, state: 1, durationMs, cached });
		assert.strictEqual(remember(history, 'a', pass(4), 10).previousMs, undefined);
		assert.strictEqual(remember(history, 'a', pass(undefined, true), 10).durationMs, 4);
		assert.strictEqual(remember(history, 'a', pass(9), 10).previousMs, undefined);
		assert.strictEqual(remember(history, 'a', pass(30), 10).previousMs, 9);
		assert.strictEqual(remember(history, 'a', pass(undefined), 10).durationMs, undefined);
		assert.strictEqual(history.a, 30);
	});

	test('remember keeps the native times of coverage runs out of the history of the times Strict usually takes', () => {
		const history: TimingHistory = { a: 30 };
		assert.strictEqual(remember(history, 'a', { lineNumber: 2, state: 1, durationMs: 1, native: true }, 0).durationMs, 1);
		assert.strictEqual(history.a, 30);
	});

	test('slowestTests sorts timed results by duration and leaves out untimed ones', () => {
		const result = (lineNumber: number, durationMs?: number) => ({ lineNumber, state: 1, durationMs });
		assert.deepStrictEqual(slowestTests([result(1, 0.2), result(2), result(3, 238), result(4, 12)], 2).map((test) =>
			test.lineNumber), [3, 4]);
	});

	test('inline failure is only the discrepancy', () => {
		assert.strictEqual(formatInlineFailure({
			expected: '"Hello, yo!"',
			actual: '"Hello"'
		}), 'expected "Hello, yo!"  got "Hello"');
	});
});
