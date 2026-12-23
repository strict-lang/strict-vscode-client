import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { evaluate, evaluatedType } from '../../implementations';
import { findStrictRoot } from '../../paths';
import { parseType, scopeAt } from '../../strictIndex';

suite('evaluate with the installed strict', () => {
	test('members, parameters, calls, texts, lists and types show their value, an unknown name its error', async () => {
		const root = findStrictRoot(process.env.STRICT_ROOT, [], process.cwd());
		assert.ok(root, 'Strict compiler required');
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-evaluate-'));
		try {
			const file = path.join(folder, 'Deal.strict');
			const source = ['has number', 'Scaled(first Number, words Texts, times Number = 3) Number', '\tDeal(3).Scaled(2, ("a", "b")) is 6',
				'\tnumber * first', 'Names Texts', '\tDeal(1).Names is ("a", "b")', '\t("a", "b")', ''].join('\n');
			fs.writeFileSync(file, source);
			const own = parseType(file, source);
			const types = [own, ...['Number', 'Text', 'List', 'Boolean', 'Range'].map((name) => path.join(root, `${name}.strict`))
				.map((base) => parseType(base, fs.readFileSync(base, 'utf8')))];
			const lines = source.split('\n');
			const scope = scopeAt(types, own, lines, 3, true);
			const value = async (expression: string) => {
				const result = await evaluate(root, folder, file, source, scope.method!, expression, evaluatedType(expression, scope));
				return result.value ?? result.error;
			};
			const expected = [['number * 2', '0'], ['number is 0', 'true'], ['first + times', '3'], ['words.Length', '0'],
				['Deal(4).Scaled(5, ("a", "b"))', '20'],
				['"a" + "b"', '"ab"'], ['Deal(1).Names', '("a", "b")'], ['(1, 2)', '(1, 2)'], ['Range(1, 5)', 'Range(1, 5)'],
				['Deal(4)', '4'], ['number > 1 or number is 0', 'true'], ['numbr', 'NameNotFound: numbr']];
			assert.deepStrictEqual(await Promise.all(expected.map(async ([expression]) => [expression, await value(expression)])), expected);
			assert.strictEqual(fs.readFileSync(file, 'utf8'), source);
		} finally {
			fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		}
	}).timeout(20000);
});
