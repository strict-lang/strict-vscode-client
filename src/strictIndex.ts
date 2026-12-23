import * as fs from 'fs';
import * as path from 'path';
import { normalizeFsPath } from './paths';
import { closingBracket, discoverStrictTests, typeNameFromPath } from './scrunchDiscover';
export { closingBracket } from './scrunchDiscover';

export type StrictParameter = { name: string; type: string; optional: boolean };
export type StrictMember = { name: string; type: string; line: number; text: string; lines?: string[] };
export type StrictMethod = { name: string; header: string; line: number; endLine: number; parameters: StrictParameter[];
	returns: string; tests: string[]; implementation: string[] };
export type StrictType = { name: string; file: string; members: StrictMember[]; methods: StrictMethod[] };
/** A value of `type` (`element` for lists), or the type itself when `isType`, like `Vector2` in `Vector2.One`. */
export type Resolved = { type: StrictType; element?: string; isType?: boolean };
export type Entry = { owner: StrictType; name: string; method?: StrictMethod; member?: StrictMember };
/** `loops` are the iterables of the `for` loops around a line (innermost last), the loops without `in` set `value`. */
export type Local = { keyword: string; expression: string; loops: string[] };
export type Scope = { types: StrictType[]; own: StrictType; method?: StrictMethod;
	locals: Map<string, Local>; loops: string[] };

const memberLine = /^(has|constant|mutable) (\S+)(?: (.*))?$/;
const explicitType = /^[A-Z][\w/]*(\([^)]*\))?/;
const skippedFolders = new Set(['node_modules', 'bin', 'obj', 'out']);
export const keywords = new Set(['and', 'constant', 'else', 'for', 'from', 'if', 'in', 'is', 'mutable', 'not', 'or',
	'return', 'then', 'to', 'with', 'xor']);
const visibleCache = new WeakMap<StrictType[], Map<string, StrictType[]>>();
const entriesCache = new WeakMap<StrictType, Entry[]>();
const namedCache = new WeakMap<StrictType[], Map<string, StrictType>>();

export function parseType(file: string, text: string): StrictType {
	const source = text.replace(/^﻿/, '');
	const lines = source.split(/\r?\n/);
	const name = typeNameFromPath(file);
	const members: StrictMember[] = [];
	for (let line = 0; line < lines.length; line++) {
		const match = memberLine.exec(lines[line]);
		if (!match) {
			continue;
		}
		let endLine = line;
		let balance = bracketBalance(lines[line]);
		while (balance > 0 && endLine + 1 < lines.length) {
			const next = lines[endLine + 1];
			if (next.trim() && !/^[\t )]/.test(next)) {
				break;
			}
			balance += bracketBalance(next);
			endLine++;
		}
		const memberLines = endLine > line ? lines.slice(line, endLine + 1) : undefined;
		members.push({ name: match[2], type: declaredType(match[2], match[3] ?? '', name, members, memberLines), line,
			text: lines[line], ...memberLines ? { lines: memberLines } : {} });
		line = endLine;
	}
	const methods = discoverStrictTests(source).filter((method) => !/^[()[\]]/.test(method.header)).map((method): StrictMethod => {
		let endLine = method.lineNumber;
		while (endLine + 1 < lines.length && /^(\s|$)/.test(lines[endLine + 1])) {
			endLine++;
		}
		const header = lines[method.lineNumber];
		const methodName = /^[^\s(]+/.exec(header)?.[0] ?? header;
		let rest = header.slice(methodName.length);
		let parameters: string[] = [];
		if (rest.startsWith('(')) {
			const close = closingBracket(rest);
			parameters = splitArguments(rest.slice(1, close));
			rest = rest.slice(close + 1);
		}
		const tests = method.tests.map((test) => test.expression);
		const returns = rest.replace(/\s(slow|native)\s*$/, '').trim();
		return {
			name: methodName, header, line: method.lineNumber, endLine, returns: returns.startsWith('=') ? '' : returns,
			parameters: parameters.map((parameter) => {
				const [parameterName, ...typeAndDefault] = parameter.split(' ');
				const typeText = typeAndDefault.join(' ');
				return { name: parameterName, type: declaredType(parameterName, typeText, name, members),
					optional: typeText.includes('= ') };
			}),
			tests, implementation: lines.slice(method.lineNumber + 1, endLine + 1).filter((line) => line.trim()).slice(tests.length)
		};
	});
	return { name, file, members, methods };
}

function declaredType(name: string, rest: string, own: string, members: StrictMember[], memberLines?: string[]): string {
	const explicit = explicitType.exec(rest)?.[0];
	const value = /^= (.+)$/.exec(rest)?.[1];
	if (!explicit && memberLines && memberLines.length > 1 && value?.startsWith('(')) {
		const firstItem = memberLines.slice(1).map((line) => line.trim().replace(/,$/, '')).find((line) => line && line !== ')');
		const element = firstItem ? valueType(firstItem, members) : '';
		return element ? `List(${element})` : 'List';
	}
	return explicit ?? (value !== undefined ? valueType(value, members) : name === 'other' ? own :
		name[0].toUpperCase() + name.slice(1));
}

function bracketBalance(text: string): number {
	let balance = 0;
	let inText = false;
	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		inText = character === '"' && text[index - 1] !== '\\' ? !inText : inText;
		balance += inText ? 0 : character === '(' ? 1 : character === ')' ? -1 : 0;
	}
	return balance;
}

export function valueType(value: string, members: StrictMember[]): string {
	return /^-?\d/.test(value) ? 'Number' : value.startsWith('"') ? 'Text' : value.startsWith('(') ? 'List' :
		/^(true|false)$/.test(value) ? 'Boolean' : /^([A-Z]\w*)\(/.exec(value)?.[1] ??
		members.find((member) => member.name === value)?.type ?? '';
}

export function splitArguments(text: string): string[] {
	const parts = [''];
	let depth = 0;
	let inText = false;
	for (const character of text) {
		inText = character === '"' ? !inText : inText;
		depth += inText ? 0 : character === '(' ? 1 : character === ')' ? -1 : 0;
		if (character === ',' && depth === 0 && !inText) {
			parts.push('');
		} else {
			parts[parts.length - 1] += character;
		}
	}
	return parts.map((part) => part.trim()).filter(Boolean);
}

/** `Numbers` and `List(Number)` are lists of Number, `Mutable(Number)` is used as a Number, packages are skipped. */
export function typeNamed(typeText: string, types: StrictType[]): Resolved | undefined {
	const generic = /^([\w/]+)\((.+)\)$/.exec(typeText);
	const base = (generic?.[1] ?? typeText).replace(/^.*\//, '');
	if ((base === 'Mutable' || base === 'Slow') && generic) {
		return typeNamed(generic[2], types);
	}
	const named = firstNamed(types);
	const type = named.get(base);
	if (type) {
		return { type, element: generic?.[2] };
	}
	const single = base.endsWith('s') ? named.get(base.slice(0, -1)) : undefined;
	const list = named.get('List');
	return single && list ? { type: list, element: single.name } : undefined;
}

/** The first type of each name, built once for the same array because typeNamed asks thousands of times per file. */
function firstNamed(types: StrictType[]): Map<string, StrictType> {
	let named = namedCache.get(types);
	if (!named) {
		named = new Map();
		for (const type of types) {
			if (!named.has(type.name)) {
				named.set(type.name, type);
			}
		}
		namedCache.set(types, named);
	}
	return named;
}

/** Types in the order Strict finds them from file: its own package, then outward through each parent package, so typeNamed
 * takes the namesake nearest to file. */
export function visibleFrom(file: string, types: StrictType[]): StrictType[] {
	const folder = normalizeFsPath(path.dirname(file));
	const cache = visibleCache.get(types) ?? new Map<string, StrictType[]>();
	visibleCache.set(types, cache);
	if (!cache.has(folder)) {
		const parts = folder.split('/');
		const ranked = types.map((type) => {
			const other = normalizeFsPath(path.dirname(type.file)).split('/');
			const index = parts.findIndex((part, partIndex) => part !== other[partIndex]);
			return { type, shared: index < 0 ? parts.length : index, depth: other.length };
		});
		// A child package comes after the own one, Strict searches the direct types of a package before its children.
		cache.set(folder, ranked.sort((first, second) => second.shared - first.shared || first.depth - second.depth)
			.map((candidate) => candidate.type));
	}
	return cache.get(folder)!;
}

/** A declaration on this line: `name = expression` (a let), `constant` or `mutable`, or `for name in`. */
export function localOf(line: string): { keyword: string; name: string; expression: string } | undefined {
	const declared = /^\t*(constant|mutable|for) (\w+) (?:=|in) (.+)$/.exec(line);
	if (declared) {
		return { keyword: declared[1], name: declared[2], expression: declared[3] };
	}
	const assigned = /^\t*(\w+) = (.+)$/.exec(line);
	return assigned ? { keyword: 'let', name: assigned[1], expression: assigned[2] } : undefined;
}

/** localOf when the line introduces that name. A later `name =` assigns a mutable, member, parameter or `logger`. */
export function introducedLocal(line: string, scope: Scope): { keyword: string; name: string; expression: string } | undefined {
	const local = localOf(line);
	const known = local?.keyword === 'let' && (scope.locals.has(local.name) || local.name === 'value' || local.name === 'index' ||
		local.name === 'logger' || scope.own.members.some((member) => member.name === local.name) ||
		scope.method?.parameters.some((parameter) => parameter.name === local.name) === true);
	return local && !known ? local : undefined;
}

/** Names known at line, its own declaration only withLine (hover and hints on it), not inside its initializer. */
export function scopeAt(types: StrictType[], own: StrictType, lines: string[], line: number, withLine = false): Scope {
	const method = own.methods.find((candidate) => candidate.line < line && line <= candidate.endLine);
	const locals = new Map<string, Local>();
	const loops: Array<{ indent: number; iterable: string }> = [];
	const iterables = () => loops.map((loop) => loop.iterable);
	(method ? lines.slice(method.line + 1, line + 1) : []).forEach((text, index, body) => {
		const indent = /^\t*/.exec(text)![0].length;
		const isLine = index === body.length - 1;
		while (text && loops.length > 0 && loops[loops.length - 1].indent >= indent) {
			loops.pop();
		}
		const local = introducedLocal(text, { types, own, method, locals, loops: iterables() });
		if (local && (withLine || !isLine)) {
			locals.set(local.name, { keyword: local.keyword, expression: local.expression, loops: iterables() });
		} else if (!local && !isLine && /^\t+for\b/.test(text)) {
			loops.push({ indent, iterable: text.trim().slice(4) });
		}
	});
	return { types, own, method, locals, loops: iterables() };
}

/** Type of an expression, chain like `vector.Normalize.X`, `"hi".Length`, `numbers(0)` or `(a + b).Floor`. */
export function resolve(chain: string, scope: Scope, depth = 0): Resolved | undefined {
	const expression = chain.trim();
	if (!expression || depth > 20) {
		return undefined;
	}
	const conditional = splitConditional(expression);
	if (conditional) {
		return resolve(conditional.thenBranch, scope, depth + 1) ??
			(conditional.elseBranch ? resolve(conditional.elseBranch, scope, depth + 1) : undefined);
	}
	for (const words of [['or', 'xor'], ['and']]) {
		const logical = splitTopLevelWords(expression, words);
		if (logical) {
			const parts = logical.parts.map((part) => resolve(part, scope, depth + 1));
			const allNumber = parts.some(Boolean) && parts.every((part) => !part || part.type.name === 'Number');
			return typeNamed(allNumber ? 'Number' : 'Boolean', scope.types);
		}
	}
	if (splitTopLevelWords(expression, ['is not in', 'is in', 'is not', 'is', 'in']) || hasTopLevelComparison(expression)) {
		return typeNamed('Boolean', scope.types);
	}
	const arithmetic = splitTopLevelOperators(expression, ['+', '-']) ??
		splitTopLevelOperators(expression, ['*', '/', '%']) ?? splitTopLevelOperators(expression, ['^']);
	if (arithmetic) {
		let current = resolve(arithmetic.parts[0], scope, depth + 1);
		for (let index = 0; index < arithmetic.operators.length; index++) {
			current = binaryResult(arithmetic.operators[index], current,
				() => resolve(arithmetic.parts[index + 1], scope, depth + 1), scope.types);
		}
		return current;
	}
	const conversion = splitConversion(expression);
	if (conversion) {
		return typeNamed(conversion, scope.types);
	}
	if (/^not\s+/.test(expression)) {
		return typeNamed('Boolean', scope.types);
	}
	if (expression.startsWith('-') && !/^-\d/.test(expression)) {
		return resolve(expression.slice(1), scope, depth + 1);
	}
	const [first, ...rest] = splitChain(expression);
	let current = resolveFirst(first, scope, depth);
	for (const segment of rest) {
		const [, name, call] = /^(\w+)(\(.*\))?$/s.exec(segment) ?? [];
		const entry = current && membersOf(current, scope.types).find((candidate) => candidate.name === name);
		current = entry?.method ? returned(entry.method, current!, scope.types)
			: entry?.member && indexed(memberResolved(entry.member, entry.owner, scope.types, depth + 1), call, scope.types);
	}
	return current;
}

export function memberResolved(member: StrictMember, own: StrictType, types: StrictType[], depth = 0): Resolved | undefined {
	const initializer = memberInitializer(member);
	if ((!member.type || member.type === 'List') && initializer && depth <= 20) {
		const scope: Scope = { types: visibleFrom(own.file, types), own, locals: new Map(), loops: [] };
		const resolved = resolve(initializer, scope, depth + 1);
		if (resolved) {
			return resolved;
		}
	}
	return member.type ? typeNamed(member.type, types) : undefined;
}

function memberInitializer(member: StrictMember): string | undefined {
	if (member.lines && member.lines.length > 1) {
		const first = member.lines.slice(1).map((line) => line.trim().replace(/,$/, '')).find((line) => line && line !== ')');
		return first ? `(${first}, ${first})` : undefined;
	}
	return /^[^=]+= (.+)$/.exec(member.text)?.[1];
}

function scanTopLevel(text: string, visit: (index: number, character: string) => boolean | void): void {
	let depth = 0;
	let inText = false;
	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		inText = character === '"' && text[index - 1] !== '\\' ? !inText : inText;
		if (inText) {
			continue;
		}
		if (character === '(') {
			depth++;
		} else if (character === ')') {
			depth--;
		} else if (depth === 0 && visit(index, character)) {
			return;
		}
	}
}

function splitConditional(text: string): { thenBranch: string; elseBranch?: string } | undefined {
	let thenStart = -1;
	let nested = 0;
	let elseStart = -1;
	scanTopLevel(text, (index) => {
		if (index === 0 || !/\s/.test(text[index - 1])) {
			return false;
		}
		if (text.startsWith('then', index) && /\s/.test(text[index + 4] ?? '')) {
			if (thenStart < 0) {
				thenStart = index + 5;
			} else {
				nested++;
			}
		} else if (thenStart >= 0 && text.startsWith('else', index) && /\s/.test(text[index + 4] ?? '')) {
			if (nested === 0) {
				elseStart = index;
				return true;
			}
			nested--;
		}
		return false;
	});
	return thenStart >= 0 ? {
		thenBranch: text.slice(thenStart, elseStart < 0 ? text.length : elseStart),
		elseBranch: elseStart >= 0 ? text.slice(elseStart + 5) : undefined
	} : undefined;
}

function splitTopLevelWords(text: string, words: string[]): { parts: string[]; operators: string[] } | undefined {
	const parts: string[] = [];
	const operators: string[] = [];
	let start = 0;
	let skipUntil = 0;
	scanTopLevel(text, (index) => {
		if (index < skipUntil || index === 0 || !/\s/.test(text[index - 1])) {
			return;
		}
		const word = words.find((candidate) => text.startsWith(candidate, index) && /\s/.test(text[index + candidate.length] ?? ''));
		if (word) {
			parts.push(text.slice(start, index).trim());
			operators.push(word);
			start = index + word.length;
			skipUntil = start;
		}
	});
	if (operators.length === 0) {
		return undefined;
	}
	parts.push(text.slice(start).trim());
	return { parts, operators };
}

function hasTopLevelComparison(text: string): boolean {
	let found = false;
	scanTopLevel(text, (_index, character) => {
		if (character === '<' || character === '>') {
			found = true;
			return true;
		}
		return false;
	});
	return found;
}

function splitTopLevelOperators(text: string, targets: string[]): { parts: string[]; operators: string[] } | undefined {
	const parts: string[] = [];
	const operators: string[] = [];
	let start = 0;
	scanTopLevel(text, (index, character) => {
		if (!targets.includes(character) || index === 0) {
			return;
		}
		if (character === '-' && !isBinaryMinus(text, index)) {
			return;
		}
		parts.push(text.slice(start, index).trim());
		operators.push(character);
		start = index + 1;
	});
	if (operators.length === 0) {
		return undefined;
	}
	parts.push(text.slice(start).trim());
	return { parts, operators };
}

function isBinaryMinus(text: string, index: number): boolean {
	if (!/\s/.test(text[index - 1]) || !/\s/.test(text[index + 1] ?? '')) {
		return false;
	}
	const before = text.slice(0, index).trimEnd();
	const lastWord = /\w+$/.exec(before)?.[0];
	return /[\w")]$/.test(before) && (!lastWord || !keywords.has(lastWord));
}

function splitConversion(text: string): string | undefined {
	let conversionAt = -1;
	scanTopLevel(text, (index) => {
		if (index > 0 && /\s/.test(text[index - 1]) && text.startsWith('to ', index)) {
			const candidate = text.slice(index + 3).trim();
			if (/^[A-Z][\w/]*(?:\([^)]*\))?$/.test(candidate)) {
				conversionAt = index + 3;
				return true;
			}
		}
		return false;
	});
	return conversionAt >= 0 ? text.slice(conversionAt).trim() : undefined;
}

function binaryResult(operator: string, left: Resolved | undefined, right: () => Resolved | undefined, types: StrictType[]):
	Resolved | undefined {
	const method = left && membersOf(left, types).find((entry) => entry.name === operator)?.method;
	if (method) {
		return returned(method, left!, types);
	}
	if (left?.type.name === 'Text' && operator === '+') {
		return left;
	}
	if (left?.type.name === 'List' && ['+', '-', '*', '/'].includes(operator)) {
		return left;
	}
	if (left?.type.name === 'Number' && ['+', '-', '*', '/', '%', '^'].includes(operator)) {
		if (operator === '+') {
			const other = right();
			if (other?.type.name === 'List') {
				return other;
			}
		}
		return left;
	}
	if (operator === '+') {
		const other = right();
		if (other?.type.name === 'List') {
			return other;
		}
	}
	return undefined;
}

function splitChain(chain: string): string[] {
	const number = /^-?\d+(\.\d+)?/.exec(chain)?.[0] ?? '';
	const segments = [number];
	let depth = 0;
	let inText = false;
	for (const character of chain.slice(number.length)) {
		inText = character === '"' ? !inText : inText;
		depth += inText ? 0 : character === '(' ? 1 : character === ')' ? -1 : 0;
		if (character === '.' && depth === 0 && !inText) {
			segments.push('');
		} else {
			segments[segments.length - 1] += character;
		}
	}
	return number ? segments : segments.slice(segments[0] ? 0 : 1);
}

function resolveFirst(segment: string, scope: Scope, depth: number): Resolved | undefined {
	if (segment.startsWith('(') && closingBracket(segment) === segment.length - 1) {
		const items = splitArguments(segment.slice(1, -1));
		if (items.length === 0) {
			return undefined;
		}
		if (items.length === 1) {
			return resolve(items[0], scope, depth + 1);
		}
		const list = typeNamed('List', scope.types)?.type;
		const element = resolve(items[0], scope, depth + 1);
		return list ? { type: list, element: element ? element.element ? `${element.element}s` : element.type.name : undefined }
			: undefined;
	}
	if (/^(-?\d|"|(true|false)$)/.test(segment)) {
		return typeNamed(valueType(segment, []), scope.types);
	}
	const [, name, call] = /^(\w+)(\(.*\))?$/s.exec(segment) ?? [];
	if (!name) {
		return undefined;
	}
	if (name === 'value' && scope.loops.length > 0) {
		const loops = scope.loops.slice(0, -1);
		return indexed(iterated(resolve(scope.loops[loops.length] || 'value', { ...scope, loops }, depth + 1), scope.types), call,
			scope.types);
	}
	const parameter = scope.method?.parameters.find((candidate) => candidate.name === name);
	const ownMember = scope.own.members.find((candidate) => candidate.name === name);
	const declared = name === 'value' ? typeNamed(scope.own.name, scope.types)
		: name === 'index' ? typeNamed('Number', scope.types)
		: parameter ? typeNamed(parameter.type, scope.types)
		: ownMember ? memberResolved(ownMember, scope.own, scope.types, depth + 1)
		: name === 'logger' && scope.method ? typeNamed('Logger', scope.types) : undefined;
	const local = scope.locals.get(name);
	const localType = local && resolve(local.expression, { ...scope, loops: local.loops }, depth + 1);
	const value = declared ?? (local?.keyword === 'for' ? iterated(localType, scope.types) : localType);
	if (value) {
		return indexed(value, call, scope.types);
	}
	const entry = membersOf({ type: scope.own }, scope.types).find((candidate) => candidate.name === name);
	if (entry) {
		return entry.method ? returned(entry.method, { type: scope.own }, scope.types)
			: indexed(memberResolved(entry.member!, entry.owner, scope.types, depth + 1), call, scope.types);
	}
	const type = typeNamed(name, scope.types);
	return type && { ...type, isType: !call };
}

function indexed(resolved: Resolved | undefined, call: string | undefined, types: StrictType[]): Resolved | undefined {
	return call && resolved ? resolved.element ? typeNamed(resolved.element, types) : undefined : resolved;
}

// Infer loop values from list elements or iterator declarations. Dictionary pairs and enum values remain unknown.
function iterated(resolved: Resolved | undefined, types: StrictType[]): Resolved | undefined {
	const list = resolved?.element ? resolved : resolved?.type.members.map((member) => typeNamed(member.type, types))
		.find((member) => member?.element);
	const iterator = /^Iterator\((\w+)\)$/.exec(resolved?.type.methods.find((method) => method.name === 'for')?.returns ?? '');
	return list ? typeNamed(list.element!, types) : iterator ? typeNamed(iterator[1], types)
		: resolved?.type.members.some((member) => member.type === 'Iterator') ? resolved : undefined;
}

/** A method returning its own type keeps the element of the receiver, `numbers.Reverse` stays a list of Number. */
function returned(method: StrictMethod, receiver: Resolved, types: StrictType[]): Resolved | undefined {
	const type = method.returns === 'Generic' ? receiver.element ? typeNamed(receiver.element, types) : undefined
		: typeNamed(method.returns, types);
	return type?.type === receiver.type && !type.element ? { type: receiver.type, element: receiver.element } : type;
}

/** Members and named methods usable after a dot: the type's own, then those of each type it has (`has number`). */
export function membersOf(resolved: Resolved, types: StrictType[]): Entry[] {
	const delegated = resolved.type.members.filter((member) => member.text.startsWith('has ')).flatMap((member) => {
		const type = typeNamed(member.type, types)?.type;
		return type && type !== resolved.type ? entries(type) : [];
	});
	return [...entries(resolved.type), ...delegated];
}

function entries(type: StrictType): Entry[] {
	const known = entriesCache.get(type) ?? [...type.members.map((member) => ({ owner: type, name: member.name, member })),
		...type.methods.filter((method) => isNamed(method.name)).map((method) => ({ owner: type, name: method.name, method }))];
	entriesCache.set(type, known);
	return known;
}

// Bodyless native types also count as traits.
export function isTrait(type: StrictType | undefined): boolean {
	return type !== undefined && type.methods.length > 0 && type.methods.every((method) =>
		method.tests.length + method.implementation.length === 0 && !/^[^\s(]+(\(.*\))? = /.test(method.header));
}

export function isNamed(name: string): boolean {
	return /^[A-Za-z]\w*$/.test(name) && !keywords.has(name);
}

/** The expression chain ending at the end of text, `numbers(0)` in `value + numbers(0)`. */
export function chainBefore(text: string): string {
	let depth = 0;
	let index = text.length;
	while (index > 0) {
		const character = text[index - 1];
		if (character === '"') {
			const start = text.lastIndexOf('"', index - 2);
			if (start < 0) {
				break;
			}
			index = start;
			continue;
		}
		if (character === '(' && depth === 0 || depth === 0 && !/[\w.()]/.test(character)) {
			break;
		}
		depth += character === ')' ? 1 : character === '(' ? -1 : 0;
		index--;
	}
	return text.slice(index);
}

/** The innermost call around the end of text with the index of the argument written there. */
export function callBefore(text: string): { callee: string; argument: number } | undefined {
	const opened: Array<{ index: number; commas: number }> = [];
	let inText = false;
	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		inText = character === '"' ? !inText : inText;
		if (inText) {
			continue;
		}
		if (character === '(') {
			opened.push({ index, commas: 0 });
		} else if (character === ')') {
			opened.pop();
		} else if (character === ',' && opened.length > 0) {
			opened[opened.length - 1].commas++;
		}
	}
	for (const open of opened.reverse()) {
		const callee = chainBefore(text.slice(0, open.index));
		if (callee) {
			return { callee, argument: open.commas };
		}
	}
	return undefined;
}

export function strictFiles(folder: string): string[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(folder, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => entry.isDirectory() ? isSkipped(entry.name) ? [] : strictFiles(path.join(folder, entry.name))
		: entry.name.endsWith('.strict') ? [path.join(folder, entry.name)] : []);
}

/** strictFiles in the same order without blocking the editor meanwhile. */
export async function strictFilesAsync(folder: string): Promise<string[]> {
	const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => []);
	return (await Promise.all(entries.map(async (entry) => entry.isDirectory()
		? isSkipped(entry.name) ? [] : strictFilesAsync(path.join(folder, entry.name))
		: entry.name.endsWith('.strict') ? [path.join(folder, entry.name)] : []))).flat();
}

export function isSkipped(folderName: string): boolean {
	return folderName.startsWith('.') || skippedFolders.has(folderName);
}
