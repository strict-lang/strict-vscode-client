import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canonicalFormat, formatted, printed } from '../../formatting';
import { findStrictRoot } from '../../paths';

suite('formatting', () => {
	test('formatted indents with tabs, removes trailing whitespace and blank lines in methods and at the end', () => {
		assert.strictEqual(formatted(['has number', ' \t', 'Doubled Number  ', '    Gizmo(3).Doubled is 6', '', '\t  ',
			'  \t"a  b" + number ', '', '\t'].join('\n')),
		['has number', '', 'Doubled Number', '\tGizmo(3).Doubled is 6', '\t"a  b" + number'].join('\n'));
		assert.strictEqual(formatted('has number\n\t\n\n'), 'has number\n');
	});

	test('formatted keeps the nesting of files indented with 2 spaces, a stray space before a member is no tab', () => {
		assert.strictEqual(formatted([' has numbers', 'Sum Number', '  Loop.Sum is 0', '  mutable total = 0', '  for numbers',
			'    total = total + value', '  total'].join('\n')), ['has numbers', 'Sum Number', '\tLoop.Sum is 0',
			'\tmutable total = 0', '\tfor numbers', '\t\ttotal = total + value', '\ttotal'].join('\n'));
	});

	test('printed is what strict format printed without the line break ending the print, in the line endings of the source', () => {
		assert.strictEqual(printed('has number\r\nRun\r\n\tnumber + 1\r\n', 'has number\nRun\n\tnumber+1'),
			'has number\nRun\n\tnumber + 1');
		assert.strictEqual(printed('has number\n\n', 'has number\r\n'), 'has number\r\n');
	});

	test('printed is nothing when strict format changed more than whitespace and brackets, it may drop unparsable words', () => {
		assert.strictEqual(printed('Run\n\tif (number > 0)\n', 'Run\n\tif number > 0'), 'Run\n\tif (number > 0)');
		assert.strictEqual(printed('Run\n\tTODO(this)\n', 'Run\n\tTODO fix this later'), undefined);
		assert.strictEqual(printed('\n', '\thas number\n\tRun\n\t\tnumber'), undefined);
	});

	test('printed rejects output that loses a line, loses a bracket or leaves brackets unbalanced', () => {
		assert.strictEqual(printed('Run\n\tlogger.Log(a + b * c)\n', 'Run\n\tlogger.Log((a + b) * c)'), undefined);
		assert.strictEqual(printed('Run\n\tx = 7\n', 'Run\n\tx = (7)'), undefined);
		assert.strictEqual(printed('Run\n\tlogger.Log((1 + 2)\n', 'Run\n\tlogger.Log((1 + 2))'), undefined);
		assert.strictEqual(printed('Run\n\tlogger.Log(1 + 2 to Text)\n', 'Run\n\tlogger.Log((1 + 2) to Text)'), undefined);
		assert.strictEqual(printed('Run\n\ta = 1 b = 2\n', 'Run\n\ta = 1\n\tb = 2'), undefined);
		assert.strictEqual(printed('Run\n\tlogger.Log("a")\n', 'Run\n\tlogger.Log(\n\t\t"a"\n\t)'), undefined);
		assert.strictEqual(printed('Run\n\tlogger.Log("a (b")\n', 'Run\n\tlogger.Log("a (b")'), 'Run\n\tlogger.Log("a (b")');
	});

	test('formatted only changes the lines of the range and keeps the line endings', () => {
		assert.strictEqual(formatted('Doubled Number\r\n  1 is 1  \r\n\r\n\t2 ', 1, 2), 'Doubled Number\r\n\t1 is 1\r\n\t2 ');
	});

	test('canonicalFormat formats unsaved and untitled code with strict format instead of reading stale disk content', async function () {
		this.timeout(15000);
		const root = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'));
		if (!root) {
			this.skip();
		}
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-fmt-'));
		try {
			const file = path.join(folder, 'Sample.strict');
			fs.writeFileSync(file, 'has number\nOld Number\n\tnumber\n');
			const unsaved = 'has number\nTwice Number\n    Sample(3).Twice is 6\n    number*2';
			assert.strictEqual(await canonicalFormat(root, folder, file, unsaved, false),
				'has number\nTwice Number\n\tSample(3).Twice is 6\n\tnumber * 2');
			assert.strictEqual(await canonicalFormat(root, root, 'Untitled-1', 'Run\n\tx=(1,2)', false),
				'Run\n\tx = (1, 2)');
		} finally {
			fs.rmSync(folder, { recursive: true, force: true });
		}
	});
});
