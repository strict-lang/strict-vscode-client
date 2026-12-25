import * as fs from 'fs';
import * as path from 'path';
import { normalizeFsPath } from './paths';
import {
	callBefore, called, calledEntry, chainBefore, Entry, isTrait, isTypeCalled, keywords, localsOf, membersOf, narrowedScope, packageBefore, parseType, resolve, Scope,
	scopeAt, scopesOf, statementBefore, StrictMethod, StrictType, typeNamed,
	typesKnownTo, visibleFrom
} from './strictIndex';

export type Source = { file: string; text: string };
/** A type (isType), a member or method of owner, or a parameter or local of method in the file of owner. */
export type Target = { name: string; owner: StrictType; isType?: boolean; method?: StrictMethod };
export type NativeLocation = { file: string; line: number; preview?: string };
/** A word using a target, `cells` for the type Cell, inside method (header, test or implementation) when in one. */
export type Hit = { file: string; line: number; character: number; word: string; method?: StrictMethod; isTest: boolean };
export type Edit = { file: string; line: number; character: number; length: number; text: string };
/** `isOuter` for `outer.Marker`, the type Marker also next to a method called like it. */
export type Word = { character: number; word: string; dotted: boolean; isOuter: boolean };

const anyWord = '[A-Za-z_]\\w*';
const reserved = new Set([...keywords, 'has', 'value', 'index', 'logger', 'true', 'false']);
const parsedSources = new WeakMap<Source, { own: StrictType; lines: string[] }>();
const sourceFilesCache = new WeakMap<Source[], Set<string>>();
const anywhereCache = new WeakMap<StrictType[], Map<string, Entry[]>>();
/** All types the ones known to a file were taken from. */
const knownFrom = new WeakMap<StrictType[], StrictType[]>();

/** What the word at character names, resolved like completion and hover do. */
export function targetAt(source: Source, types: StrictType[], line: number, character: number): Target | undefined {
	const { own, lines } = parsed(source);
	const word = wordAt(lines[line] ?? '', character);
	const scope = scopeAt(known(own, types), own, lines, line);
	const method = methodAt(own, line);
	if (!word || method?.line === line && word.character === 0) {
		return word && { name: word.word, owner: own };
	}
	const argument = argumentAt(lines, line, word, scope);
	if (argument) {
		return { name: word.word, owner: argument.owner, method: argument.method };
	}
	const declared = localsOf(lines[line]).some((local) => local.name === word.word);
	if (method && !word.dotted && (declared || scope.locals.has(word.word) || isParameter(method, word.word))) {
		return { name: word.word, owner: own, method };
	}
	const entry = entryAt(lines, word, scope, line);
	const named = typeNamed(packageBefore(lines[line].slice(0, word.character)) + word.word, scope.types);
	const type = named?.element && named.type.name !== word.word ? typeNamed(named.element, scope.types)?.type : named?.type;
	return entry ? { name: entry.name, owner: entry.owner } : type && !word.dotted ? { name: type.name, owner: type, isType: true }
		: undefined;
}

/** Where F12 goes from character: the one declaration of the parameter, local, member, method, native C or type there. */
export function definitionAt(source: Source, types: StrictType[], line: number, character: number):
	{ file: string; line: number } | undefined {
	const target = targetAt(source, types, line, character);
	if (!target) {
		return undefined;
	}
	if (target.method) {
		return sameFile(source, target.owner) ? localPlace(source, target.method, target.name)
			: { file: target.owner.file, line: target.method.line };
	}
	const native = nativeImplementation(target.owner, target.isType ? undefined : target.name);
	return native ? { file: native.file, line: native.line } : declarationOf(target);
}

/** Native C function (`<Type>_<Method>`) or C file in `<package>/native/*.c` for bodyless traits/methods. */
export function nativeImplementation(type: StrictType, methodName?: string): NativeLocation | undefined {
	const bodyless = (method: StrictMethod) =>
		method.implementation.length === 0 && !/^[^\s(]+(\(.*\))? = /.test(method.header);
	if (methodName) {
		const method = type.methods.find((candidate) => candidate.name === methodName);
		if (method && !bodyless(method)) {
			return undefined;
		}
	} else if (!type.methods.some(bodyless)) {
		return undefined;
	}
	const nativeFolder = path.join(path.dirname(type.file), 'native');
	const files = nativeCFiles(nativeFolder, type.name);
	for (const file of files) {
		const found = findNativeFunction(file, type.name, methodName);
		if (found) {
			return found;
		}
	}
	const preferred = path.join(nativeFolder, `${type.name}.c`);
	return !methodName && files.some((file) => normalizeFsPath(file) === normalizeFsPath(preferred))
		? { file: preferred, line: 0 } : undefined;
}

function nativeCFiles(nativeFolder: string, typeName: string): string[] {
	try {
		const preferred = `${typeName.toLowerCase()}.c`;
		return fs.readdirSync(nativeFolder, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith('.c'))
			.sort((first, second) => Number(second.name.toLowerCase() === preferred) - Number(first.name.toLowerCase() === preferred))
			.map((entry) => path.join(nativeFolder, entry.name));
	} catch {
		return [];
	}
}

function findNativeFunction(file: string, typeName: string, methodName?: string): NativeLocation | undefined {
	let lines: string[];
	try {
		lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
	} catch {
		return undefined;
	}
	const suffix = methodName ?? '[A-Za-z_]\\w*';
	const definition = new RegExp(`^\\s*(?:STRICT_EXPORT\\s+)?[A-Za-z_][\\w*\\s]*\\b${typeName}_${suffix}\\s*\\(`);
	let line = lines.findIndex((text) => definition.test(text) && !text.trimEnd().endsWith(';'));
	if (line < 0 && methodName) {
		const fallback = new RegExp(`(?:\\b${typeName}_${methodName}\\s*\\(|\\bUNAVAILABLE\\s*\\(\\s*${methodName}\\b)`);
		line = lines.findIndex((text) => fallback.test(text));
	}
	if (line < 0) {
		return undefined;
	}
	const end = lines.slice(line, line + 3).findIndex((text) => text.includes('{') || text.includes(')'));
	const preview = lines.slice(line, line + (end < 0 ? 1 : end + 1)).join('\n').replace(/\s*\{.*$/, '').trim();
	return { file, line, preview };
}

/** Ctrl+F12: implementations of a trait, its member or method, else the one definition like in Visual Studio. */
export function implementationsAt(source: Source, types: StrictType[], line: number, character: number):
	Array<{ file: string; line: number }> {
	const target = targetAt(source, types, line, character);
	return !target ? [] : target.method ? [definitionAt(source, types, line, character)!] : implementationsOf(target, types);
}

/** The member or method the word at character names, as hover shows it. */
export function memberAt(source: Source, types: StrictType[], line: number, character: number): Entry | undefined {
	const { own, lines } = parsed(source);
	const word = wordAt(lines[line] ?? '', character);
	return word && entryAt(lines, word, scopeAt(known(own, types), own, lines, line), line);
}

/** The member or the method with the parameter the word at character passes by name: `Shift(3).Scaled(2, offset = 5)`. */
export function passedAt(source: Source, types: StrictType[], line: number, character: number): Entry | undefined {
	const { own, lines } = parsed(source);
	const word = wordAt(lines[line] ?? '', character);
	return word && argumentAt(lines, line, word, scopeAt(known(own, types), own, lines, line));
}

/** What word names in `Tower(1, kills = 3)`: the member of the called type or the parameter of the called method. */
export function argumentAt(lines: string[], line: number, word: Word, scope: Scope): Entry | undefined {
	if (word.dotted || !/^ = /.test(lines[line].slice(word.character + word.word.length))) {
		return undefined;
	}
	const before = statementBefore(lines, line, word.character);
	const call = /[(,]\s*$/.test(before) ? callBefore(before) : undefined;
	if (!call || methodAt(scope.own, line)?.line === line) {
		return undefined;
	}
	const dot = call.callee.lastIndexOf('.');
	const name = call.callee.slice(dot + 1);
	const receiver = dot > 0 && call.callee !== `outer.${name}` ? resolve(call.callee.slice(0, dot), scope) : { type: scope.own };
	const taking = (entry: Entry | undefined) => entry?.method?.parameters.some((parameter) => parameter.name === word.word)
		? { ...entry, name: word.word } : undefined;
	const passed = (receiver ? membersOf(receiver, scope.types) : []).filter((entry) => entry.name === name && taking(entry));
	const type = dot < 0 || call.callee === `outer.${name}` ? typeNamed(name, scope.types)?.type : undefined;
	const member = type?.members.find((candidate) => candidate.name === word.word);
	return taking(calledEntry(passed, name, [])) ?? (member ? { owner: type!, name: word.word, member }
		: taking(type?.methods.filter((method) => method.name === 'from').map((method) => ({ owner: type, name, method })).find(taking)));
}

function localPlace(source: Source, method: StrictMethod, name: string): { file: string; line: number } {
	return { file: source.file, line: localLine(parsed(source).lines, method, name) };
}

function declarationOf(target: Target): { file: string; line: number } {
	const named = (candidate: { name: string }) => candidate.name === target.name;
	return { file: target.owner.file, line: target.isType ? 0
		: target.owner.members.find(named)?.line ?? target.owner.methods.find(named)?.line ?? 0 };
}

/** The line declaring a parameter (the method header) or local of method. */
function localLine(lines: string[], method: StrictMethod, name: string): number {
	const declaration = isParameter(method, name) ? method.line : lines.findIndex((text, line) => line > method.line &&
		line <= method.endLine && localsOf(text).some((local) => local.name === name));
	return declaration < 0 ? method.line : declaration;
}

/** Words naming target: a type also as plural, `List(Type)`, `Package/Type` and members or parameters named after it. The ones
 * within a part of sources give all of them when asked for each part. */
export function references(target: Target, sources: Source[], types: StrictType[], within = sources): Hit[] {
	if (target.method) {
		const source = within.find((candidate) => sameFile(candidate, target.owner));
		return [...source ? localHits(source, target.method, target.name, types) : [], ...argumentHits(target, within, types)];
	}
	return target.isType ? typeHits(target.owner, sources, types, within) : memberHits(target, within, types);
}

/** Uses of a parameter in its method, of a local from its declaration on (a member of that name may be used before). */
function localHits(source: Source, method: StrictMethod, name: string, types: StrictType[],
	scopes?: Array<{ before: Scope; withLine: Scope }>): Hit[] {
	const { own, lines } = parsed(source);
	const first = localLine(lines, method, name);
	const scopeTypes = known(own, types);
	const methodScopes = scopes ? undefined : scopesOf(scopeTypes, own, lines, first, method.endLine);
	return lines.slice(first, method.endLine + 1).flatMap((text, offset) => {
		const line = first + offset;
		const words = wordsIn(text, name);
		if (words.length === 0) {
			return [];
		}
		const scope = scopes ? scopes[line].before : methodScopes![offset].before;
		return words.filter((word) => !word.dotted && !argumentAt(lines, line, word, scope))
			.map((word) => hit(source.file, own, lines, line, word));
	});
}

/** Calls passing the parameter target by name. */
function argumentHits(target: Target, sources: Source[], types: StrictType[]): Hit[] {
	return !isParameter(target.method, target.name) ? [] : sources.filter((source) => source.text.includes(`${target.name} = `))
		.flatMap((source) => {
			const { own, lines } = parsed(source);
			const scopeTypes = known(own, types);
			let scopes: Array<{ before: Scope; withLine: Scope }> | undefined;
			return lines.flatMap((text, line) => {
				const words = text.includes(`${target.name} = `) ? wordsIn(text, target.name) : [];
				if (words.length === 0) {
					return [];
				}
				scopes ??= scopesOf(scopeTypes, own, lines);
				return words.filter((word) => {
					const argument = argumentAt(lines, line, word, scopes![line].before);
					return argument?.method?.header === target.method!.header && sameFile(argument.owner, target.owner);
				}).map((word) => hit(source.file, own, lines, line, word));
			});
		});
}

function memberHits(target: Target, sources: Source[], types: StrictType[]): Hit[] {
	return sources.filter((source) => source.text.includes(target.name)).flatMap((source) => {
		const { own, lines } = parsed(source);
		const scopeTypes = known(own, types);
		let scopes: Array<{ before: Scope; withLine: Scope }> | undefined;
		return lines.flatMap((text, line) => {
			const words = text.includes(target.name) ? wordsIn(text, target.name) : [];
			if (words.length === 0) {
				return [];
			}
			scopes ??= scopesOf(scopeTypes, own, lines);
			return words.filter((word) => {
				const entry = entryAt(lines, word, scopes![line].before, line);
				return entry !== undefined && sameFile(entry.owner, target.owner);
			}).map((word) => hit(source.file, own, lines, line, word));
		});
	});
}

function typeHits(type: StrictType, sources: Source[], types: StrictType[], within: Source[]): Hit[] {
	const lower = type.name[0].toLowerCase() + type.name.slice(1);
	const plural = types.some((other) => other.name === `${type.name}s`) ? '' : 's?';
	const isNamedAfter = (name: string, typeText: string) => [lower, `${lower}s`, type.name, `${type.name}s`].includes(name) &&
		name[0].toUpperCase() + name.slice(1) === typeText.replace(/^.*\//, '');
	const sourceFiles = sourceFilesOf(sources);
	const wordPattern = `(?:${type.name}|${lower})s?`;
	const isDirectType = (word: string) => word === type.name || (plural !== '' && word === `${type.name}s`);
	return within.filter((source) => source.text.includes(type.name) || source.text.includes(lower)).flatMap((source) => {
		const { own, lines } = parsed(source);
		const scopeTypes = known(own, types);
		let scopes: Array<{ before: Scope; withLine: Scope }> | undefined;
		const getScopes = () => scopes ??= scopesOf(scopeTypes, own, lines);
		const lineHits = lines.flatMap((text, line) => {
			if (!text.includes(type.name) && !text.includes(lower)) {
				return [];
			}
			const words = wordsIn(text, wordPattern);
			if (words.length === 0) {
				return [];
			}
			const scope = getScopes()[line].before;
			return words.filter((word) => {
				const entry = entryAt(lines, word, scope, line);
				if (entry) {
					return entry.member !== undefined && sourceFiles.has(normalizeFsPath(entry.owner.file)) &&
						isNamedAfter(entry.member.name, entry.member.type);
				}
				if (!word.dotted && isDirectType(word.word)) {
					return true;
				}
				const argument = argumentAt(lines, line, word, scope);
				const parameter = argument?.method && sourceFiles.has(normalizeFsPath(argument.owner.file))
					? argument.method.parameters.find((candidate) => candidate.name === word.word) : undefined;
				return parameter !== undefined && isNamedAfter(parameter.name, parameter.type);
			}).map((word) => hit(source.file, own, lines, line, word));
		});
		const parameters = own.methods.flatMap((method) => method.parameters.filter((parameter) =>
			isNamedAfter(parameter.name, parameter.type)).flatMap((parameter) =>
			localHits(source, method, parameter.name, types, getScopes())));
		return [...lineHits, ...parameters];
	});
}

/** The member or method word refers to, none for parameters, locals and types, a type beats what a member type lends. */
function entryAt(lines: string[], word: Word, scope: Scope, line: number): Entry | undefined {
	const argument = argumentAt(lines, line, word, scope);
	if (argument) {
		return argument.member ? argument : undefined;
	}
	if ((word.isOuter && scope.loops.length === 0 || packageBefore(lines[line].slice(0, word.character))) &&
		typeNamed(word.word, scope.types)) {
		return undefined;
	}
	const named = (entries: Entry[]) => entries.filter((entry) => entry.name === word.word);
	if (!word.dotted) {
		const found = scope.locals.has(word.word) || isParameter(methodAt(scope.own, line), word.word) ? []
			: named(membersOf({ type: scope.own }, scope.types));
		const own = found.find((entry) => entry.owner === scope.own);
		const isDeclared = methodAt(scope.own, line)?.line === line && word.character === 0;
		if (own && !isDeclared && isTypeCalled(own, called(lines[line].slice(word.character)).calls, scope.types)) {
			return undefined;
		}
		return own ?? (typeNamed(word.word, scope.types) ? undefined : found[0]);
	}
	const statement = statementBefore(lines, line, word.character - 1);
	const chain = chainBefore(statement);
	const receiver = resolve(chain, narrowedScope(scope, statement));
	const direct = named(receiver ? membersOf(receiver, scope.types) : [])[0];
	if (direct) {
		return direct;
	}
	if (receiver && !receiver.isType && /^[A-Z]\w*$/.test(chain)) {
		const fallback = typeNamed(chain, scope.types);
		const onType = fallback && named(membersOf(fallback, scope.types))[0];
		if (onType) {
			return onType;
		}
	}
	// Unresolved members fall back to the only type that defines them.
	const anywhere = () => namedAnywhere(word.word, scope);
	const only = (entries: Entry[]) => entries.every((entry) => sameFile(entry.owner, entries[0].owner)) ? entries[0] : undefined;
	return only(anywhere());
}

/** Every member and method called name of the types known gave, looked up once for all types and not for each file. */
function namedAnywhere(name: string, scope: Scope): Entry[] {
	const all = knownFrom.get(scope.types) ?? scope.types;
	let names = anywhereCache.get(all);
	if (!names) {
		names = new Map();
		for (const entry of all.flatMap((type) => type.beside ? [] : membersOf({ type }, []))) {
			const entries = names.get(entry.name);
			if (entries) {
				entries.push(entry);
			} else {
				names.set(entry.name, [entry]);
			}
		}
		anywhereCache.set(all, names);
	}
	return [...membersOf({ type: scope.own }, []).filter((entry) => entry.name === name),
		...(names.get(name) ?? []).filter((entry) => !sameFile(entry.owner, scope.own))];
}

/** Replaces the name in every hit (`cells` of the type Cell becomes `tiles`), an implicitly typed member or parameter keeps
 * its type: renaming `has textWriter` to output gives `has output TextWriter`. */
export function renameEdits(target: Target, name: string, hits: Hit[]): Edit[] {
	const declaration = target.isType ? undefined : implicitDeclaration(target);
	const typed = declaration && name[0].toUpperCase() + name.slice(1) !== declaration.type ? ` ${declaration.type}` : '';
	return hits.map((hit) => ({ file: hit.file, line: hit.line, character: hit.character, length: target.name.length,
		text: (hit.word.startsWith(target.name) ? name : name[0].toLowerCase() + name.slice(1)) + (sameFile(hit, target.owner) &&
		hit.line === declaration?.line && hit.character === declaration.character ? typed : '') }));
}

function implicitDeclaration(target: Target): { line: number; character: number; type: string } | undefined {
	const member = target.method ? undefined : target.owner.members.find((candidate) => candidate.name === target.name);
	const parameter = target.method?.parameters.find((candidate) => candidate.name === target.name);
	const inHeader = parameter && new RegExp(`(?<=[(,] ?)${target.name}(?=[,)])`).exec(target.method!.header);
	return member && /^\w+ \w+( with .*)?$/.test(member.text)
		? { line: member.line, character: member.text.indexOf(' ') + 1, type: member.type }
		: inHeader ? { line: target.method!.line, character: inHeader.index, type: parameter!.type } : undefined;
}

/** Why Strict would not take name for target: 2-50 letters or digits, no keyword, types upper case, not taken yet. */
export function nameError(target: Target, name: string, types: StrictType[]): string | undefined {
	const taken = name !== target.name && (target.isType ? types.some((type) => type.name === name)
		: [...membersOf({ type: target.owner }, types), ...target.method?.parameters ?? [],
			...(target.method?.implementation ?? []).flatMap(localsOf)].some((entry) => entry.name === name));
	return !/^[A-Za-z][A-Za-z\d]{1,49}$/.test(name) || reserved.has(name)
		? `${name} is no Strict name: 2-50 letters or digits, no keyword, value, index or logger`
		: target.isType && !/^[A-Z]/.test(name) ? `Type names start upper case: ${name}`
		: taken ? `${name} already exists` : undefined;
}

/** Type of the expression ending at character, the element type for lists. */
export function typeAt(source: Source, types: StrictType[], line: number, character: number): StrictType | undefined {
	const { own, lines } = parsed(source);
	const scope = { ...scopeAt(known(own, types), own, lines, line), method: methodAt(own, line) };
	const resolved = resolve(chainBefore(statementBefore(lines, line, character)), scope);
	return resolved?.element ? typeNamed(resolved.element, scope.types)?.type : resolved?.type;
}

/** For a trait (or a member of one) the members of the types having it, for a trait method their methods of its name,
 * for native traits/methods their C implementation, else its own declaration like in Visual Studio. */
export function implementationsOf(target: Target, types: StrictType[]): Array<{ file: string; line: number }> {
	const member = target.isType ? undefined : target.owner.members.find((candidate) => candidate.name === target.name);
	const trait = member ? typeNamed(member.type, visibleFrom(target.owner.file, types))?.type : target.owner;
	const name = target.isType || member ? undefined : target.name;
	const native = nativeImplementation(target.owner, target.isType ? undefined : target.name);
	const nativeList = native ? [{ file: native.file, line: native.line }] : [];
	if (!trait || target.method || !isTrait(trait)) {
		return target.method ? [] : nativeList.length > 0 ? nativeList : [declarationOf(target)];
	}
	const strict = types.flatMap((type) => type.members.filter((candidate) => {
		const has = candidate.text.startsWith('has ') && typeNamed(candidate.type, visibleFrom(type.file, types))?.type;
		return has && sameFile(has, trait);
	}).flatMap((candidate) => name === undefined ? [{ file: type.file, line: candidate.line }] : type.methods.filter((method) =>
		method.name === name).map((method) => ({ file: type.file, line: method.line }))));
	return [...strict, ...nativeList];
}

/** Hits grouped by the method containing them (its tests apart) or the members, declarations left out. */
export function callers(hits: Hit[]): Hit[][] {
	const groups = new Map<string, Hit[]>();
	for (const hit of hits.filter((candidate) => candidate.line !== candidate.method?.line || candidate.character > 0)) {
		const key = `${normalizeFsPath(hit.file)}:${hit.method?.line ?? 'members'}:${hit.isTest}`;
		groups.set(key, [...groups.get(key) ?? [], hit]);
	}
	return [...groups.values()];
}

/** Methods the implementation (not the tests) of the method declared at line calls, with the words calling them. */
export function calls(source: Source, line: number, types: StrictType[]): Array<{ entry: Entry; hits: Hit[] }> {
	const { own, lines } = parsed(source);
	const method = own.methods.find((candidate) => candidate.line === line);
	const found = new Map<StrictMethod, { entry: Entry; hits: Hit[] }>();
	const scopeTypes = known(own, types);
	for (let index = line + 1; method && index <= method.endLine; index++) {
		const scope = scopeAt(scopeTypes, own, lines, index);
		const words = method.tests.includes(lines[index].trimStart()) ? [] : wordsIn(lines[index], anyWord);
		for (const word of words) {
			const entry = entryAt(lines, word, scope, index);
			if (entry?.method) {
				found.set(entry.method, { entry, hits: [...found.get(entry.method)?.hits ?? [],
					hit(source.file, own, lines, index, word)] });
			}
		}
	}
	return [...found.values()];
}

function sourceFilesOf(sources: Source[]): Set<string> {
	let files = sourceFilesCache.get(sources);
	if (!files) {
		files = new Set(sources.map((source) => normalizeFsPath(source.file)));
		sourceFilesCache.set(sources, files);
	}
	return files;
}

function parsed(source: Source): { own: StrictType; lines: string[] } {
	if (!parsedSources.has(source)) {
		parsedSources.set(source, { own: parseType(source.file, source.text),
			lines: source.text.replace(/^﻿/, '').split(/\r?\n/) });
	}
	return parsedSources.get(source)!;
}

function known(own: StrictType, types: StrictType[]): StrictType[] {
	const found = typesKnownTo(own, types);
	knownFrom.set(found, types);
	return found;
}

/** Whole words matching pattern outside of texts, dotted when called on a receiver. */
function wordsIn(text: string, pattern: string): Word[] {
	const code = text.replace(/"(?:[^"\\]|\\.)*"/g, (literal) => ' '.repeat(literal.length));
	return [...code.matchAll(new RegExp(`\\b${pattern}\\b`, 'g'))].map((match) =>
		({ character: match.index!, word: match[0], dotted: /(?<!\bouter)\.$/.test(code.slice(0, match.index)),
			isOuter: /\bouter\.$/.test(code.slice(0, match.index)) }));
}

function wordAt(text: string, character: number): Word | undefined {
	return wordsIn(text, anyWord).find((candidate) => candidate.character <= character &&
		character <= candidate.character + candidate.word.length);
}

function hit(file: string, own: StrictType, lines: string[], line: number, word: Word): Hit {
	const method = methodAt(own, line);
	return { file, line, character: word.character, word: word.word, method,
		isTest: line !== method?.line && method?.tests.includes(lines[line].trimStart()) === true };
}

function methodAt(own: StrictType, line: number): StrictMethod | undefined {
	return own.methods.find((method) => method.line <= line && line <= method.endLine);
}

function isParameter(method: StrictMethod | undefined, name: string): boolean {
	return method?.parameters.some((parameter) => parameter.name === name) === true;
}

function sameFile(first: { file: string }, second: { file: string }): boolean {
	return normalizeFsPath(first.file) === normalizeFsPath(second.file);
}
