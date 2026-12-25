import * as assert from 'assert';
import { semanticTokens } from '../../insightModel';
import { definitionAt } from '../../navigationModel';
import { callBefore, chainBefore, isTrait, membersOf, narrowedScope, parseType, resolve, scopeAt } from '../../strictIndex';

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

	test('a number or unknown value plus a text is a text, a choice between an error and a value is the value', () => {
		const error = parseType('C:/Strict/Error.strict', 'has name Text');
		const lines = ['constant Missing = Error("Missing")', 'Read(count Number) Number', '\tcount'];
		const reading = parseType('C:/Code/Reading.strict', lines.join('\n'));
		const scope = scopeAt([reading, error, ...types], reading, lines, 2);
		const typeOf = (expression: string) => resolve(expression, scope)?.type.name;
		assert.deepStrictEqual(['count + " s"', '(count * 2).Clamp + "%"', 'count + 1 + " of " + count', 'lost + " s"', 'count + count',
			'count + (1, 2)'].map(typeOf), ['Text', 'Text', 'Text', 'Text', 'Number', 'List']);
		assert.deepStrictEqual(['count < 0 then Error("Negative") else "a"', 'count < 0 then Missing else count',
			'count < 0 then Missing else count < 1 then Error("Low") else "a"', 'count is Error then count else "a"',
			'count is Error then Missing else lost', 'count < 0 then count else Missing', 'Error("Negative")',
			'count < 0 then (count) else (1, 2)', 'count < 0 then (count + 1) else 5'].map(typeOf),
		['Text', 'Number', 'Text', 'Text', 'Error', 'Number', 'Error', 'List', 'Number']);
	});

	test('a value taken by its key has the type get returns, a list its element', () => {
		const json = parseType('C:/Strict/Json/Json.strict', ['has text', 'get(key Text) Json', '\tvalue', 'Elements Jsons', '\t(value, value)',
			'Name Text', '\ttext'].join('\n'));
		const lines = ['has json', 'Read Text', '\tjson("name").Name'];
		const reading = parseType('C:/Code/Reading.strict', lines.join('\n'));
		const scope = scopeAt([reading, json, ...types], reading, lines, 2);
		assert.deepStrictEqual(['json("name")', 'json("name").Name', 'json("a")("b").Name', 'Json("{}")("a").Elements(1)("b")', 'json.Elements(0)',
			'json.Name("a")'].map((chain) => resolve(chain, scope)?.type.name), ['Json', 'Text', 'Text', 'Json', 'Json', 'Character']);
	});

	test('a type with its package before it is that type, not a nearer one or a method called like it', () => {
		const lines = ['has number', 'Level Number', '\tShop(1).Level is 1', '\tnumber', 'Start(level Far/Level) Number', '\tFar/Level(2).height'];
		const shop = parseType('C:/Code/Near/Shop.strict', lines.join('\n'));
		const near = parseType('C:/Code/Near/Level.strict', 'has width Number');
		const far = parseType('C:/Code/Far/Level.strict', 'has height Text');
		const all = [shop, near, far, ...types];
		const scope = scopeAt(all, shop, lines, 5);
		assert.deepStrictEqual(['Far/Level(2)', 'Far/Level', 'level', 'Near/Level(2)', 'Gone/Level(2)'].map((chain) =>
			resolve(chain, scope)?.type.file), [far, far, far, near, near].map((type) => type.file));
		assert.strictEqual(resolve('Far/Level(2).height', scope)?.type.name, 'Text');
		assert.strictEqual(definitionAt({ file: shop.file, text: lines.join('\n') }, all, 5, 6)?.file, far.file);
		assert.deepStrictEqual(semanticTokens(lines, shop, all).filter((token) => token.line === 5).map((token) => token.type), ['type', 'property']);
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

	test('parseType and resolve handle exact/slow/native/with Step headers, mutable parameters, nameless package members and or-types', () => {
		const anyType = parseType('C:/Strict/Any.strict', 'to Text\n\t""');
		const size = parseType('C:/Strict/Math/Size.strict', 'has Width Number');
		const lines = [
			'has Math/Size',
			'has parent Vector2 or None',
			'has amount Number with Step 0.01',
			'Scale(mutable numbers, factor Number with Step 0.01 Floor) Number with Step 0.01 exact',
			'\tnumbers.First * factor',
			'Find Vector2 or Error slow exact',
			'\tparent',
			'Either Boolean or Text native exact',
			'\t"ok"',
			'Use Number',
			'\tSize.Width + parent.X + Scale((1), 2) + Find.X'
		];
		const modern = parseType('C:/Code/Modern.strict', lines.join('\n'));
		assert.deepStrictEqual(modern.members.map((member) => [member.name, member.type]), [
			['Size', 'Math/Size'], ['parent', 'Vector2 or None'], ['amount', 'Number']
		]);
		assert.deepStrictEqual(modern.methods.map((method) => [method.name, method.returns, method.parameters.map((p) => `${p.name}:${p.type}`)]), [
			['Scale', 'Number', ['numbers:Numbers', 'factor:Number']],
			['Find', 'Vector2 or Error', []],
			['Either', 'Boolean or Text', []],
			['Use', 'Number', []]
		]);
		const all = [modern, anyType, size, ...types];
		const scope = scopeAt(all, modern, lines, 10);
		assert.deepStrictEqual(['Size', 'Size.Width', 'parent', 'parent.X', 'Scale((1), 2)', 'Find', 'Find.X', 'Either'].map(
			(expr) => resolve(expr, scope)?.type.name),
		['Size', 'Number', 'Vector2', 'Number', 'Number', 'Vector2', 'Number', 'Any']);
	});

	test('for over Dictionary resolves value.Key and value.Value and is-guards narrow Error and or-types', () => {
		const dict = parseType('C:/Strict/Dictionary.strict', [
			'has keysAndValues List(key Generic, mappedValue Generic)',
			'get(key Generic) Generic'
		].join('\n'));
		const listWithPairs = parseType('C:/Strict/List.strict', 'Key Generic\nValue Generic\nFirst Generic\nLast Generic\nLength Number');
		const errorType = parseType('C:/Strict/Error.strict', 'Name Text');
		const textWithUpper = parseType('C:/Strict/Text.strict', 'Upper Text\nLength Number');
		const lines = [
			'Parse(input Text) Number',
			'\t0',
			'Check(item Number or Text) Text',
			'\tdict = Dictionary(("a", 1), ("b", 2))',
			'\tfor dict',
			'\t\tvalue.Key + value.Value',
			'\tres = Parse("x")',
			'\tif res is Error',
			'\t\treturn res.Name',
			'\tres is Error then res.Name else item is Text then item.Upper else "ok"'
		];
		const demo = parseType('C:/Code/Demo.strict', lines.join('\n'));
		const all = [demo, dict, listWithPairs, errorType, textWithUpper, number];
		const loopScope = scopeAt(all, demo, lines, 5);
		assert.strictEqual(resolve('dict', loopScope)?.type.name, 'Dictionary');
		assert.strictEqual(resolve('dict.First.Key', loopScope)?.type.name, 'Text');
		assert.strictEqual(resolve('dict.Last.Value', loopScope)?.type.name, 'Number');
		assert.strictEqual(resolve('value', loopScope)?.type.name, 'List');
		assert.strictEqual(resolve('value.Key', loopScope)?.type.name, 'Text');
		assert.strictEqual(resolve('value.Value', loopScope)?.type.name, 'Number');
		const errBlockScope = scopeAt(all, demo, lines, 8);
		assert.strictEqual(resolve('res', errBlockScope)?.type.name, 'Error');
		assert.strictEqual(resolve('res.Name', errBlockScope)?.type.name, 'Text');
		const inlineScope = scopeAt(all, demo, lines, 9);
		assert.strictEqual(resolve('res.Name', narrowedScope(inlineScope, '\tres is Error then '))?.type.name, 'Text');
		assert.strictEqual(resolve('item.Upper', narrowedScope(inlineScope,
			'\tres is Error then res.Name else item is Text then '))?.type.name, 'Text');
		assert.strictEqual(resolve('res', narrowedScope(inlineScope, '\tres is Error then res.Name else '))?.type.name, 'Number');
	});

	test('defaults with constraints, List/Dictionary defaults, own factory methods and type-vs-constant chains resolve cleanly', () => {
		const colorValue = parseType('C:/Strict/ColorValue.strict', 'has Alpha = 1 with value >= 0 and value <= 1');
		const projectile = parseType('C:/Code/Projectile.strict', 'has damage Number');
		const foreignSample = parseType('C:/Other/Sample.strict', 'has other Number');
		const designType = parseType('C:/Code/Design.strict', 'Read Design\n\tDesign\nLevel(num Number) Text\n\t""');
		const sizeType = parseType('C:/Strict/Size.strict', 'has Width Number');
		const lookoutLines = [
			'has color ColorValue',
			'has shots = List(Projectile)',
			'constant waiting = Sample(1)',
			'constant Design = Size(1920, 1080)',
			'Sample(slot Number) Lookout',
			'\tLookout(color)',
			'Steered Number',
			'\tfor shots',
			'\t\tvalue.damage',
			'\tdesign = Design.Read',
			'\topening = design.Level(1)',
			'\t(color.Alpha - 0.5).Absolute + waiting.Steered'
		];
		const lookout = parseType('C:/Code/Lookout.strict', lookoutLines.join('\n'));
		assert.strictEqual(lookout.members[1].type, 'List(Projectile)');
		const numWithAbs = parseType('C:/Strict/Number.strict', 'has iterator\nAbsolute Number\n\tvalue\n-(other) Number\n\tvalue - other');
		const all = [lookout, colorValue, projectile, foreignSample, designType, sizeType, numWithAbs, text, list];
		const loopScope = scopeAt(all, lookout, lookoutLines, 8);
		assert.strictEqual(resolve('value.damage', loopScope)?.type.name, 'Number');
		const endScope = scopeAt(all, lookout, lookoutLines, 11, true);
		assert.strictEqual(resolve('color.Alpha', endScope)?.type.name, 'Number');
		assert.strictEqual(resolve('(color.Alpha - 0.5).Absolute', endScope)?.type.name, 'Number');
		assert.strictEqual(resolve('waiting', endScope)?.type.name, 'Lookout');
		assert.strictEqual(resolve('waiting.Steered', endScope)?.type.name, 'Number');
		assert.strictEqual(resolve('design', endScope)?.type.name, 'Design');
		assert.strictEqual(resolve('opening', endScope)?.type.name, 'Text');
	});
});
