import * as assert from 'assert';
import { callBefore, chainBefore, isTrait, membersOf, parseType, resolve, scopeAt } from '../../strictIndex';

export const number = parseType('C:/Strict/Number.strict', [
	'has iterator',
	'constant Epsilon = 0.00001',
	'digits Numbers',
	'\t123.digits is (1, 2, 3)',
	'\t(value / 10).digits + value % 10',
	'Clamp(minimum = 0, maximum = 1) Number',
	'\t1.7.Clamp(0.5, 1.5) is 1.5',
	'\t0.3.Clamp is 0.3',
	'\tvalue > maximum then maximum else value < minimum then minimum else value',
	'IsNearlyEqual(other, difference = Epsilon) Boolean',
	'\t2.30000001.IsNearlyEqual(2.3)',
	'\t(value - other).Absolute < difference',
	'Increment(amount = 1) Mutable(Number)',
	'\tMutable(5).Increment is 6',
	'\tvalue = value + amount',
	'+(other) Number',
	'\t3 + 4 is 7',
	'\tvalue + other'
].join('\n'));
export const text = parseType('C:/Strict/Text.strict', ['has characters', 'Length Number', '\t"ab".Length is 2', '\t2'].join('\n'));
export const list = parseType('C:/Strict/List.strict', ['has elements', 'First Generic', '\t(1, 2).First is 1', '\telements(0)',
	'Reverse List', '\t(1, 2).Reverse is (2, 1)', '\t(Last, First)'].join('\n'));
export const vector = parseType('C:/Strict/Math/Vector2.strict', [
	'has numbers with Length is 2',
	'constant One = Vector2(1, 1)',
	'X Number',
	'\tVector2(1, 2).X is 1',
	'\tnumbers(0)',
	'Normalize Vector2',
	'\tVector2(0, 5).Normalize is Vector2(0, 1)',
	'\tVector2(X / 5, 1)'
].join('\n'));
export const character = parseType('C:/Strict/Character.strict', 'has number');
export const range = parseType('C:/Strict/Range.strict',
	['has iterator', 'has Start Number', 'has ExclusiveEnd Number', 'for Iterator(Number)', '\tvalue'].join('\n'));
const ownLines = [
	'has vector Vector2',
	'has name Text',
	'Scaled(factor Number) Text',
	'\tOwn(Vector2(1, 2), "a").Scaled(2) is "1"',
	'\tdoubled = vector.Normalize',
	'\tfor digit in factor.digits',
	'\t\tdoubled.X to Text'
];
const own = parseType('C:/Code/Own.strict', ownLines.join('\n'));
export const types = [own, number, text, list, vector, character, range];

suite('strict index', () => {
	test('parseType reads members, parameters with their inferred types, return types and tests', () => {
		assert.deepStrictEqual(number.members.map((member) => [member.name, member.type]),
			[['iterator', 'Iterator'], ['Epsilon', 'Number']]);
		assert.deepStrictEqual(vector.members.map((member) => [member.name, member.type]),
			[['numbers', 'Numbers'], ['One', 'Vector2']]);
		assert.deepStrictEqual(number.methods.map((method) =>
			[method.name, method.parameters.map((parameter) => `${parameter.name} ${parameter.type}`).join(', '), method.returns]), [
			['digits', '', 'Numbers'],
			['Clamp', 'minimum Number, maximum Number', 'Number'],
			['IsNearlyEqual', 'other Number, difference Number', 'Boolean'],
			['Increment', 'amount Number', 'Mutable(Number)'],
			['+', 'other Number', 'Number']
		]);
		assert.deepStrictEqual(number.methods[1].tests, ['1.7.Clamp(0.5, 1.5) is 1.5', '0.3.Clamp is 0.3']);
		assert.deepStrictEqual([number.methods[1].line, number.methods[1].endLine], [5, 8]);
		assert.deepStrictEqual(parseType('C:/Strict/Math/Ratio.strict', '﻿has number').members.map((member) => member.name),
			['number']);
	});

	test('chainBefore takes the receiver expression in front of the cursor', () => {
		assert.strictEqual(chainBefore('\tdoubled = vector.Normalize'), 'vector.Normalize');
		assert.strictEqual(chainBefore('\t1.7'), '1.7');
		assert.strictEqual(chainBefore('\tif "hi there".Length'), '"hi there".Length');
		assert.strictEqual(chainBefore('\tlogger.Log(Vector2(1, 2).Normalize'), 'Vector2(1, 2).Normalize');
		assert.strictEqual(chainBefore('\tvalue + numbers(0)'), 'numbers(0)');
	});

	test('resolve follows literals, members, parameters, locals, loop variables and return types', () => {
		const scope = scopeAt(types, own, ownLines, 6);
		const typeOf = (chain: string) => resolve(chain, scope)?.type.name;
		assert.deepStrictEqual(['1.7', '"hi"', '"hi".Length', 'vector', 'vector.Normalize.X', 'doubled', 'factor', 'digit',
			'Vector2(1, 2)', 'vector.numbers(0)', 'Vector2.One', 'name.Length', 'vector.numbers.First', 'unknown'].map(typeOf),
		['Number', 'Text', 'Number', 'Vector2', 'Number', 'Vector2', 'Number', 'Number', 'Vector2', 'Number', 'Vector2', 'Number',
			'Number', undefined]);
		assert.strictEqual(resolve('Vector2', scope)?.isType, true);
	});

	test('value is the element in a for over a list, text or range, also around a nested for x in, outside the own type', () => {
		const lines = ['has numbers', 'Sum(texts) Number', '\tfor numbers', '\t\tfor text in texts', '\t\t\tvalue',
			'\tfor texts', '\t\tfor value', '\t\t\tvalue', '\tfor Range(0, 3)', '\t\tvalue', '\tfor numbers.Reverse', '\t\tvalue',
			'\tfor 10', '\t\tvalue', '\tvalue'];
		const loops = parseType('C:/Code/Loops.strict', lines.join('\n'));
		const valueAt = (line: number) => resolve('value', scopeAt([loops, ...types], loops, lines, line))?.type.name;
		assert.deepStrictEqual([4, 6, 7, 9, 11, 13, 14].map(valueAt),
			['Number', 'Text', 'Character', 'Number', 'Number', 'Number', 'Loops']);
	});

	test('membersOf lists methods and members of a type and of the types it has', () => {
		const names = membersOf({ type: own }, types).map((entry) => `${entry.owner.name}.${entry.name}`);
		assert.deepStrictEqual(names, ['Own.vector', 'Own.name', 'Own.Scaled', 'Vector2.numbers', 'Vector2.One', 'Vector2.X',
			'Vector2.Normalize', 'Text.characters', 'Text.Length']);
	});

	test('isTrait when every method has no body, computed methods like Area = Width * Height are bodies', () => {
		assert.strictEqual(isTrait(parseType('C:/Strict/Closeable.strict', 'Close')), true);
		assert.strictEqual(isTrait(parseType('C:/Code/Rectangle.strict', 'has Width Number\nArea = Width * 2')), false);
		assert.strictEqual(isTrait(parseType('C:/Code/Empty.strict', 'has number')), false);
	});

	test('a plain assignment is a let, a later assignment keeps the mutable, and logger is the console logger', () => {
		const logger = parseType('C:/Strict/Logger.strict', 'Log(text)\n\ttext');
		const recorder = parseType('C:/Code/Recorder.strict', 'Log(text)\n\ttext');
		const lines = ['Run', '\ttotal = input + 5', '\tmutable count = 0', '\tcount = count + 1', '\tlogger.Log(total)',
			'from(logger Recorder)', '\tlogger.Log("kept")'];
		const program = parseType('C:/Code/Program.strict', lines.join('\n'));
		const scope = scopeAt([program, logger, recorder, ...types], program, lines, 4, true);
		assert.strictEqual(scope.locals.get('total')?.keyword, 'let');
		assert.strictEqual(scope.locals.get('count')?.keyword, 'mutable');
		assert.strictEqual(scope.locals.get('count')?.expression, '0');
		assert.strictEqual(resolve('logger', scope)?.type.name, 'Logger');
		assert.strictEqual(resolve('logger', scopeAt([program, logger, recorder], program, lines, 6))?.type.name, 'Recorder');
		const computed = ['Next Number', '\tnext(add = 1) = 1', '\tnext'];
		const owning = parseType('C:/Code/Computed.strict', computed.join('\n'));
		assert.strictEqual(scopeAt([owning], owning, computed, 2).locals.has('next'), false);
	});

	test('callBefore finds the called chain and the index of the argument being typed', () => {
		assert.deepStrictEqual(callBefore('\tvector.Lerp(other, '), { callee: 'vector.Lerp', argument: 1 });
		assert.deepStrictEqual(callBefore('\tVector2(1, (2'), { callee: 'Vector2', argument: 1 });
		assert.strictEqual(callBefore('\tVector2(1, 2) + 3'), undefined);
	});

	test('resolve infers parenthesized arithmetic expressions, multiline constants and string concatenation chains', () => {
		const floorNumber = parseType('C:/Strict/Number.strict', [
			'has iterator',
			'Floor Number',
			'\t2.4.Floor is 2',
			'\tvalue',
			'/(other) Number',
			'\t4 / 2 is 2',
			'\tvalue / other'
		].join('\n'));
		const listWithLength = parseType('C:/Strict/List.strict', [
			'has elements Generics',
			'Length Number',
			'\t(1, 2).Length is 2',
			'\t2',
			'Average Number',
			'\tfor elements',
			'\t\t(value / Length).Floor'
		].join('\n'));
		const averaging = parseType('C:/Code/Averaging.strict', [
			'has numbers',
			'Average Number',
			'\tfor numbers',
			'\t\t(value / numbers.Length).Floor'
		].join('\n'));
		const averageScope = scopeAt([floorNumber, listWithLength, averaging, number, text], averaging,
			['has numbers', 'Average Number', '\tfor numbers', '\t\t(value / numbers.Length).Floor'], 3);
		assert.strictEqual(resolve('(value / numbers.Length).Floor', averageScope)?.type.name, 'Number');
		const numberScope = scopeAt([floorNumber, listWithLength, text], floorNumber,
			['digits Numbers', '\t(value / 10).Floor'], 1);
		assert.strictEqual(resolve('(value / 10).Floor', numberScope)?.type.name, 'Number');
		const balanceLines = [
			'has battle Battle',
			'constant waveSpaced = " wave "',
			'constant coreLabel = " core "',
			'Summary(frame Number, events Numbers, fight Battle) Text',
			'\thead = "frame " + frame + waveSpaced + fight.wave + coreLabel + fight.core + " units " + fight.match.units.Length',
			'\tcounts = " kills " + Count(events, Sweep.Killed) + " strikes " + Count(events, Sweep.Struck)',
			'\thead + counts'
		];
		const balance = parseType('C:/Code/Balance.strict', balanceLines.join('\n'));
		const balanceScope = scopeAt([balance, floorNumber, text, list], balance, balanceLines, 6, true);
		assert.strictEqual(resolve('head', balanceScope)?.type.name, 'Text');
		assert.strictEqual(resolve('counts', balanceScope)?.type.name, 'Text');
		const art = parseType('C:/Code/Art.strict', [
			'constant extras = (',
			'\tImageContent("GroundCyber", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundCore", ".jpg", "DrawUi", "2026-12-15")',
			')',
			'Last ImageContent',
			'\textras.First'
		].join('\n'));
		const imageContent = parseType('C:/Code/ImageContent.strict', 'has name Text');
		assert.strictEqual(art.members[0].type, 'List(ImageContent)');
		assert.strictEqual(art.methods.length, 1);
		const artScope = scopeAt([art, imageContent, list, text], art, ['Last ImageContent', '\textras.First'], 1);
		assert.strictEqual(resolve('extras.First', artScope)?.type.name, 'ImageContent');
	});
});
