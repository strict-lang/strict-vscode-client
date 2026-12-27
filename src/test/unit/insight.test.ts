import * as assert from 'assert';
import {
	calledMethods, constructors, expectedType, fits, fitsEntry, fitsType, folderStats, inlayHints, memberTooltip, semanticTokens, typeText
} from '../../insightModel';
import { membersOf, parseType, scopeAt, StrictType } from '../../strictIndex';
import { list, types } from './strictIndex.test';

const iterator = parseType('C:/Strict/Iterator.strict',
	['has length', 'for Iterator(Generic)', 'in(element Generic) Boolean'].join('\n'));
const boolean = parseType('C:/Strict/Boolean.strict', '');
const shiftsLines = [
	'has numbers',
	'constant Limit = 3',
	'mutable count Number',
	'Shifted(offset Number) Number',
	'\tShifts((1, 2)).Shifted(1) is 2',
	'\tclamped = offset.Clamp(0.5, 1.5)',
	'\tmutable total = Limit',
	'\tfor digit in Range(0, 3)',
	'\t\ttotal = clamped.Clamp(digit, 2)',
	'\tunknown = missing.Call(1)',
	'\ttotal + count + numbers.First'
];
const shifts = parseType('C:/Code/Shifts.strict', shiftsLines.join('\n'));
const all = [shifts, ...types, iterator, boolean];

suite('insight', () => {
	test('colours and hints of a line look at every type of a large workspace once, not once per name', () => {
		let asked = 0;
		const others = Array.from({ length: 1000 }, (_, index): StrictType => Object.defineProperty(
			{ ...parseType(`C:/Code/Other${index}.strict`, 'has number') }, 'name', { get: () => { asked++; return `Other${index}`; } }));
		const workspace = [shifts, ...others, ...types, iterator, boolean];
		assert.deepStrictEqual(semanticTokens(shiftsLines, shifts, workspace), semanticTokens(shiftsLines, shifts, all));
		assert.deepStrictEqual(inlayHints(shiftsLines, shifts, workspace), inlayHints(shiftsLines, shifts, all));
		assert.ok(asked <= 10 * others.length, `${asked} names of ${others.length} types`);
	});

	test('inlayHints and semanticTokens stay fast on a large file with chained constants and locals', () => {
		const chained = [
			'has numbers',
			...Array.from({ length: 20 }, (_, index) => `constant Step${index} = ${index === 0 ? 'Vector2(1, 2)' : `Step${index - 1}.Normalize`}`),
			'Compute(offset Number) Number',
			'\tfirst = Step19.X + offset',
			...Array.from({ length: 25 }, (_, index) => `\tlocal${index} = ${index === 0 ? 'first' : `local${index - 1}`}.Clamp(0, Step19.X)`),
			'\tlocal24 + Step19.X'
		];
		const large = parseType('C:/Code/Large.strict', chained.join('\n'));
		const workspace = [large, ...all];
		const start = performance.now();
		const hints = inlayHints(chained, large, workspace);
		const tokens = semanticTokens(chained, large, workspace, 'C:/Strict');
		assert.ok(hints.length > 40, String(hints.length));
		assert.ok(tokens.length > 100, String(tokens.length));
		assert.ok(performance.now() - start < 200, 'inlayHints + semanticTokens exceeded 200 ms');
	});

	test('inlayHints show types of locals and loop variables, parameter and member names without colons', () => {
		const rangeLines = [
			'Pilot(level Number) Number',
			'\tmutable total = 0',
			'\tfor Range(1, level)',
			'\t\ttotal = total + value',
			'\ttotal'
		];
		const pilot = parseType('C:/Code/Pilot.strict', rangeLines.join('\n'));
		assert.deepStrictEqual(inlayHints(shiftsLines, shifts, all).map((hint) => `${hint.line}:${hint.character} ${hint.label}`), [
			'1:14  Number', '4:8 numbers', '4:24 offset', '5:8  Number', '5:24 minimum', '5:29 maximum', '6:14  Number',
			'7:10  Number', '7:20 Start', '7:23 ExclusiveEnd', '8:24 minimum', '8:31 maximum'
		]);
		assert.deepStrictEqual(inlayHints(rangeLines, pilot, [pilot, ...all]).map((hint) => `${hint.line}:${hint.character} ${hint.label}`), [
			'1:14  Number', '2:11 Start', '2:14 ExclusiveEnd'
		]);
	});

	test('semanticTokens mark resolved types, methods, members, parameters and locals, test lines and Strict folder types', () => {
		const tokens = semanticTokens(shiftsLines, shifts, all, 'C:/Strict').map((token) => `${token.line}:${shiftsLines[token.line]
			.substr(token.character, token.length)} ${[token.type, ...token.modifiers].join('.')}`);
		assert.deepStrictEqual(tokens, [
			'0:numbers property', '1:Limit enumMember', '2:count property.mutable', '2:Number type.defaultLibrary',
			'3:Shifted method', '3:offset parameter', '3:Number type.defaultLibrary', '3:Number type.defaultLibrary',
			'4:Shifts type.test', '4:Shifted method.test', '5:clamped variable.readonly', '5:offset parameter', '5:Clamp method',
			'6:total variable.mutable', '6:Limit enumMember', '7:digit variable', '7:Range type.defaultLibrary',
			'8:total variable.mutable', '8:clamped variable.readonly', '8:Clamp method', '8:digit variable',
			'9:unknown variable.readonly', '10:total variable.mutable', '10:count property.mutable', '10:numbers property',
			'10:First method'
		]);
	});

	test('names passed to a call have the colour of the member or parameter they set, also in the next lines of the call', () => {
		const racer = parseType('C:/Code/Racer.strict', ['has level Number', 'mutable count = 1', 'Race(speed = 1) Racer', '\tvalue'].join('\n'));
		const lines = ['has other Number', 'constant Fast = Racer(3, count = 2)', 'Start Racer', '\tspeed = 5',
			'\tfast = Racer(other).Race(speed = speed)', '\tRacer(4,', '\t\tcount = 5)'];
		const track = parseType('C:/Code/Track.strict', lines.join('\n'));
		const tokens = semanticTokens(lines, track, [track, racer, ...all]).filter((token) =>
			/^\w+ = /.test(lines[token.line].slice(token.character)));
		assert.deepStrictEqual(tokens.map((token) => `${token.line}:${/^\w+/.exec(lines[token.line].slice(token.character))![0]} ${
			[token.type, ...token.modifiers].join('.')}`), ['1:Fast enumMember', '1:count property.mutable', '3:speed variable.readonly',
			'4:fast variable.readonly', '4:speed parameter', '6:count property.mutable']);
	});

	test('names after a call written in several lines have their colour', () => {
		const lines = ['has numbers', 'Moved Number', '\tVector2(1,', '\t\t2).Normalize.X'];
		const moved = parseType('C:/Code/Moving.strict', lines.join('\n'));
		assert.deepStrictEqual(semanticTokens(lines, moved, [moved, ...all]).filter((token) => token.line === 3).map((token) =>
			`${lines[3].substr(token.character, token.length)} ${token.type}`), ['Normalize method', 'X method']);
	});

	test('calledMethods prefer an own method named like a type, a last line before the final newline expects the return type', () => {
		const lines = ['has numbers', 'Error(line Numbers) Number', '\tFit((1)).Error((1)) is 1', '\tline.Sum', ''];
		const fit = parseType('C:/Code/Fit.strict', lines.join('\n'));
		const error = parseType('C:/Strict/Error.strict', ['has name', 'from(name)', '\tError("a").name is "a"', '\tvalue']
			.join('\n'));
		const scope = scopeAt([fit, error, ...all], fit, lines, 3);
		assert.deepStrictEqual(calledMethods('Error', scope).map((method) => method.header), ['Error(line Numbers) Number']);
		assert.strictEqual(expectedType('\t', scope, 3), 'Number');
	});

	test('expectedType is the parameter type around the cursor or the return type on the last line, fits compares with it', () => {
		const scope = (line: number) => scopeAt(all, shifts, shiftsLines, line);
		assert.deepStrictEqual([expectedType('\tShifts(', scope(4), 4), expectedType('\tx = ', scope(5), 5),
			expectedType('\ttotal + ', scope(10), 10)], ['Numbers', undefined, 'Number']);
		const fitting = (expected: string) => ['offset', 'numbers', 'numbers.First', 'true', 'Shifts'].filter((name) =>
			fits(name, expected, scope(9)));
		assert.deepStrictEqual(['Number', 'Boolean', 'List(Number)', 'Shifts'].map(fitting),
			[['offset', 'numbers.First'], ['true'], ['numbers'], ['Shifts']]);
		assert.deepStrictEqual([fitsType('Shifts', 'Shifts'), fitsType('List', 'List(Number)'), fitsType('Boolean', 'Boolean')],
			[true, false, true]);
		const numberEntry = membersOf({ type: shifts }, all).find((entry) => entry.name === 'numbers')!;
		const shiftedEntry = membersOf({ type: shifts }, all).find((entry) => entry.name === 'Shifted')!;
		assert.deepStrictEqual([fitsEntry(numberEntry, { type: shifts }, 'List(Number)', all),
			fitsEntry(shiftedEntry, { type: shifts }, 'Number', all), fitsEntry(shiftedEntry, { type: shifts }, 'Boolean', all)],
			[true, true, false]);
	});

	test('constructors are the from methods and the members without constants and traits, computed methods are no trait', () => {
		const area = parseType('C:/Code/Area.strict', ['has Width Number', 'Area = Width * 2'].join('\n'));
		const sized = parseType('C:/Code/Sized.strict',
			['has iterator', 'has area', 'constant Unit = 1', 'from(text)', '\tSized(Area(1))'].join('\n'));
		assert.deepStrictEqual(constructors(sized, [sized, area, iterator]).map((method) => method.header),
			['Sized(text)', 'Sized(area)']);
	});

	test('typeText writes lists of single types in plural, lists of lists and other generics with brackets', () => {
		assert.deepStrictEqual([...['Number', 'Numbers', 'Process'].map((element) => typeText({ type: list, element })),
			typeText({ type: iterator, element: 'Number' })], ['Numbers', 'List(Numbers)', 'List(Process)', 'Iterator(Number)']);
	});

	test('memberTooltip shows inferred types without colons and truncates multiline members to 5 lines with ellipsis', () => {
		const imageContent = parseType('C:/Code/ImageContent.strict', 'has name Text');
		const artLines = [
			'has rush Boolean = false',
			'constant many = 2',
			'constant extras = (',
			'\tImageContent("GroundCyber", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundCore", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundPcb", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundToxic", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundLava", ".jpg", "Eagle", "2026-12-15"),',
			'\tImageContent("GroundFire", ".jpg", "Eagle", "2026-12-15")',
			')'
		];
		const art = parseType('C:/Code/Art.strict', artLines.join('\n'));
		const allTypes = [art, imageContent, ...all];
		assert.strictEqual(memberTooltip(art.members[0], art, allTypes), 'has rush Boolean = false');
		assert.strictEqual(memberTooltip(art.members[1], art, allTypes), 'constant many Number = 2');
		assert.strictEqual(memberTooltip(art.members[2], art, allTypes), [
			'constant extras ImageContents = (',
			'\tImageContent("GroundCyber", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundCore", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundPcb", ".jpg", "DrawUi", "2026-12-15"),',
			'\tImageContent("GroundToxic", ".jpg", "DrawUi", "2026-12-15"),',
			'\t...'
		].join('\n'));
	});

	test('triple-quoted multiline string constants resolve as Text without bogus tokens or hints on raw body lines', () => {
		const rawLines = [
			'constant Launch = """',
			'\tcount = Range(0, 5)',
			'\t^end:"""',
			'Length Number',
			'\tLaunch.Length'
		];
		const raw = parseType('C:/Code/Raw.strict', rawLines.join('\n'));
		const workspace = [raw, ...all];
		assert.strictEqual(raw.members[0].type, 'Text');
		assert.strictEqual(raw.members[0].lines?.length, 3);
		assert.deepStrictEqual(inlayHints(rawLines, raw, workspace).filter((hint) => hint.line === 1 || hint.line === 2), []);
		assert.deepStrictEqual(semanticTokens(rawLines, raw, workspace).filter((token) => token.line === 1 || token.line === 2), []);
	});
	test('folderStats counts the types of a folder, not those of other folders', () =>
		assert.deepStrictEqual(folderStats([shifts, iterator], 'C:\\code'), { types: 1, lines: 11, members: 2, constants: 1,
			methods: 1, tests: 1, expressions: 6 }));
});
