import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';

// Track what exec receives so we can return the right mock response
let execMockImpl: (cmd: string, opts: any, cb: Function) => any;

// Mock child_process.exec to control crystal tool output
vi.mock('child_process', () => ({
	exec: vi.fn((cmd: string, opts: any, cb: Function) => {
		if (execMockImpl) return execMockImpl(cmd, opts, cb);
		cb(null, '', '');
		return {};
	}),
}));

// Mock vscode module
vi.mock('vscode', () => {
	const Uri = {
		file: (p: string) => ({ fsPath: p }),
		parse: (p: string) => ({ fsPath: p }),
	};

	return {
		Uri,
		workspace: {
			getWorkspaceFolder: vi.fn(),
			getConfiguration: vi.fn(() => ({
				get: vi.fn((key: string) => {
					if (key === 'flags') return '';
					return undefined;
				}),
				has: vi.fn(() => false),
			})),
			createFileSystemWatcher: vi.fn(),
			openTextDocument: vi.fn(() => Promise.resolve({})),
		},
		window: {
			createOutputChannel: vi.fn(() => ({
				appendLine: vi.fn(),
				show: vi.fn(),
			})),
			setStatusBarMessage: vi.fn(() => ({ dispose: vi.fn() })),
		},
		languages: {
			createDiagnosticCollection: vi.fn(() => ({
				set: vi.fn(),
				clear: vi.fn(),
				delete: vi.fn(),
			})),
		},
		Position: class {
			constructor(public line: number, public character: number) { }
		},
		Range: class {
			constructor(
				public startLine: number,
				public startChar: number,
				public endLine: number,
				public endChar: number
			) { }
		},
		DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
		Diagnostic: class {
			constructor(public range: any, public message: string, public severity: number) { }
		},
	};
});

// Mock fs
vi.mock('fs', async () => {
	const actual = await vi.importActual<typeof import('fs')>('fs');
	return {
		...actual,
		existsSync: vi.fn(() => true),
		readFileSync: vi.fn(() => ''),
		readdirSync: vi.fn(() => []),
	};
});

import { existsSync, readdirSync, readFileSync } from 'fs';
import { workspace } from 'vscode';
import * as tools from './tools';

describe('shellEscape', () => {
	const platform = process.platform;
	const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });

	afterEach(() => setPlatform(platform));

	it.each([
		['\\code\\app.cr:3:11', '\\code\\app.cr:3:11'],
		['C:\\code\\src\\*.cr', 'C:\\code\\src\\*.cr'],
		['C:\\Users\\Ana Diaz\\app.cr', '"C:\\Users\\Ana Diaz\\app.cr"'],
		['C:\\a&b (1)\\app.cr', '"C:\\a&b (1)\\app.cr"'],
	])('escapes %s for cmd.exe', (arg, expected) => {
		setPlatform('win32');
		expect(tools.shellEscape(arg)).toBe(expected);
	});

	it('escapes with backslashes on other platforms', () => {
		setPlatform('linux');
		expect(tools.shellEscape('/code/src/*.cr')).toBe('/code/src/*.cr');
		expect(tools.shellEscape('/home/ana diaz/a&b.cr')).toBe('/home/ana\\ diaz/a\\&b.cr');
	});
});

describe('getShardTargetForFile', () => {
	const workspacePath = '/home/user/myproject';
	const mainFile = 'src/main.cr';
	const mainFilePath = path.resolve(workspacePath, mainFile);
	const depFile = 'src/helper.cr';
	const depFilePath = path.resolve(workspacePath, depFile);

	function makeDocument(filePath: string) {
		return {
			uri: { fsPath: filePath },
			fileName: filePath,
		} as any;
	}

	function makeWorkspaceFolder(dirPath: string) {
		return {
			name: path.basename(dirPath),
			uri: { fsPath: dirPath },
			index: 0,
		};
	}

	beforeEach(() => {
		vi.clearAllMocks();
		execMockImpl = undefined as any;

		vi.mocked(workspace.getWorkspaceFolder).mockReturnValue(
			makeWorkspaceFolder(workspacePath) as any
		);

		vi.mocked(existsSync).mockReturnValue(true);

		// Default exec mock: getCompilerPath calls `which crystal`
		execMockImpl = (cmd: string, _opts: any, cb: Function) => {
			if (cmd.includes('which crystal')) {
				cb(null, '/usr/bin/crystal\n', '');
			} else if (cmd.includes('tool dependencies')) {
				// Default: return empty dependency list
				cb(null, '', '');
			} else {
				cb(null, '', '');
			}
			return {};
		};
	});

	it('returns the target path immediately when the document IS the main target file', async () => {
		vi.mocked(readFileSync).mockReturnValue(`
name: myproject
version: 0.1.0
targets:
  myproject:
    main: ${mainFile}
`);

		const doc = makeDocument(mainFilePath);
		const result = await tools.getShardTargetForFile(doc);

		// With the bugfix, the main file is detected before running dependencies
		expect(result).toEqual({
			response: mainFilePath,
			error: undefined,
		});
	});

	it('returns the target path when the document is a dependency of the target', async () => {
		vi.mocked(readFileSync).mockReturnValue(`
name: myproject
version: 0.1.0
targets:
  myproject:
    main: ${mainFile}
`);

		execMockImpl = (cmd: string, _opts: any, cb: Function) => {
			if (cmd.includes('which crystal')) {
				cb(null, '/usr/bin/crystal\n', '');
			} else if (cmd.includes('tool dependencies')) {
				cb(null, `${depFile}\n`, '');
			} else {
				cb(null, '', '');
			}
			return {};
		};

		const doc = makeDocument(depFilePath);
		const result = await tools.getShardTargetForFile(doc);

		expect(result).toEqual({
			response: mainFilePath,
			error: undefined,
		});
	});

	it('returns error when the document is not a dependency of any target', async () => {
		vi.mocked(readFileSync).mockReturnValue(`
name: myproject
version: 0.1.0
targets:
  myproject:
    main: ${mainFile}
`);

		execMockImpl = (cmd: string, _opts: any, cb: Function) => {
			if (cmd.includes('which crystal')) {
				cb(null, '/usr/bin/crystal\n', '');
			} else if (cmd.includes('tool dependencies')) {
				cb(null, 'src/other.cr\n', '');
			} else {
				cb(null, '', '');
			}
			return {};
		};

		const unrelatedFile = path.resolve(workspacePath, 'src/unrelated.cr');
		const doc = makeDocument(unrelatedFile);
		const result = await tools.getShardTargetForFile(doc);

		expect(result).toEqual({
			response: undefined,
			error: true,
		});
	});

	it('returns error when shard.yml has no targets', async () => {
		vi.mocked(readFileSync).mockReturnValue(`
name: myproject
version: 0.1.0
`);

		const doc = makeDocument(mainFilePath);
		const result = await tools.getShardTargetForFile(doc);

		expect(result).toEqual({
			response: undefined,
			error: true,
		});
	});

	it('skips targets whose files do not exist on disk', async () => {
		vi.mocked(readFileSync).mockReturnValue(`
name: myproject
version: 0.1.0
targets:
  myproject:
    main: src/missing.cr
`);

		vi.mocked(existsSync).mockImplementation((p: any) => {
			if (typeof p === 'string' && p.endsWith('shard.yml')) return true;
			if (typeof p === 'string' && p.endsWith('missing.cr')) return false;
			return true;
		});

		const doc = makeDocument(mainFilePath);
		const result = await tools.getShardTargetForFile(doc);

		expect(result).toEqual({
			response: undefined,
			error: true,
		});
	});
});

describe('getShardMainPath', () => {
	const workspacePath = '/home/user/myproject';
	const file = (name: string) => path.join(workspacePath, name);
	const document = (name: string) => ({ uri: { fsPath: file(name) }, fileName: file(name) }) as any;

	let shardYml: string | undefined;
	let dependencies: string;

	beforeEach(() => {
		vi.clearAllMocks();
		shardYml = undefined;
		dependencies = '';

		vi.mocked(workspace.getWorkspaceFolder).mockReturnValue({
			name: 'myproject', uri: { fsPath: workspacePath }, index: 0
		} as any);
		vi.mocked(workspace.getConfiguration).mockReturnValue({
			get: (key: string) => ({ flags: '', dependencies: true })[key],
			has: () => false,
		} as any);

		vi.mocked(existsSync).mockImplementation((p: any) => !p.endsWith('shard.yml') || shardYml !== undefined);
		vi.mocked(readFileSync).mockImplementation(() => shardYml as any);
		execMockImpl = (cmd: string, _opts: any, cb: Function) => {
			cb(null, cmd.includes('which crystal') ? '/usr/bin/crystal\n' : dependencies, '');
			return {};
		};
	});

	it('returns the file itself when there is no shard.yml', async () => {
		expect(await tools.getShardMainPath(document('script.cr'))).toBe(file('script.cr'));
	});

	it.each([
		['no targets', 'name: myproject\nversion: 0.1.0\n'],
		['an empty `targets:`', 'name: myproject\nversion: 0.1.0\ntargets:\n'],
		['no content', ''],
	])('uses the fallbacks when shard.yml has %s', async (_name, content) => {
		shardYml = content;
		expect(await tools.getShardMainPath(document('src/myproject.cr'))).toBe(file('src/*.cr'));
		expect(await tools.getShardMainPath(document('lib/other/src/other.cr'))).toBe(file('src/*.cr'));
		expect(await tools.getShardMainPath(document('scripts/run.cr'))).toBe(file('scripts/run.cr'));
	});

	it('returns the target that requires the file', async () => {
		shardYml = 'name: myproject\ntargets:\n  myproject:\n    main: src/main.cr\n';
		dependencies = 'src/helper.cr\n';
		expect(await tools.getShardMainPath(document('src/helper.cr'))).toBe(file('src/main.cr'));
	});

	it('returns undefined when no target requires the file', async () => {
		shardYml = 'name: myproject\ntargets:\n  myproject:\n    main: src/main.cr\n';
		dependencies = 'src/helper.cr\n';
		expect(await tools.getShardMainPath(document('src/unrelated.cr'))).toBeUndefined();
	});
});

describe('execAsync', () => {
	it('uses a cache directory with a valid name on every platform', async () => {
		let cacheDir = '';
		execMockImpl = (_cmd: string, opts: any, cb: Function) => {
			cacheDir = opts.env['CRYSTAL_CACHE_DIR'];
			cb(null, '', '');
			return {};
		};

		await tools.execAsync('crystal', '/home/user/myproject', 'crystal-myproject-*.cr');
		expect(path.basename(cacheDir)).toBe('crystal-myproject-_.cr');
	});
});

describe('shellEscapeMain', () => {
	const platform = process.platform;
	const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });
	const file = (name: string) => path.join('/home/user/myproject/src', name);

	beforeEach(() => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readdirSync).mockReturnValue(['.hidden.cr', 'a.cr', 'b.cr', 'c.txt', 'myproject'] as any);
	});

	afterEach(() => setPlatform(platform));

	it('replaces a glob with the files it matches on Windows', () => {
		setPlatform('win32');
		expect(tools.shellEscapeMain(file('*.cr'))).toBe(`${tools.shellEscape(file('a.cr'))} ${tools.shellEscape(file('b.cr'))}`);
	});

	it.each([
		['the folder does not exist', false, []],
		['no file matches', true, ['c.txt']],
	])('keeps the glob on Windows when %s', (_name, exists, files) => {
		setPlatform('win32');
		vi.mocked(existsSync).mockReturnValue(exists);
		vi.mocked(readdirSync).mockReturnValue(files as any);
		expect(tools.shellEscapeMain(file('*.cr'))).toBe(tools.shellEscape(file('*.cr')));
	});

	it('keeps a single file as it is, and leaves the glob to the shell on other platforms', () => {
		setPlatform('win32');
		expect(tools.shellEscapeMain(file('a.cr'))).toBe(tools.shellEscape(file('a.cr')));

		setPlatform('linux');
		expect(tools.shellEscapeMain(file('*.cr'))).toBe(tools.shellEscape(file('*.cr')));
	});
});
