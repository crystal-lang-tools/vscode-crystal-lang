import { describe, it, expect, vi, beforeEach } from 'vitest';

// What the mocked compiler and file system return
let compiler: () => string;
let context: { error?: any, stdout: string };
let shardYml: string | undefined;

vi.mock('child_process', () => ({
	exec: vi.fn((cmd: string, _opts: any, cb: Function) => {
		if (/^(which|where) /.test(cmd)) {
			try {
				cb(null, compiler(), '');
			} catch (err) {
				cb(err, '', '');
			}
		} else if (cmd.includes('tool context')) {
			cb(context.error ?? null, context.stdout, '');
		} else {
			cb(null, '', '');
		}
		return {};
	}),
}));

vi.mock('fs', async () => ({
	...await vi.importActual<typeof import('fs')>('fs'),
	existsSync: vi.fn((p: string) => !p.endsWith('shard.yml') || shardYml !== undefined),
	readFileSync: vi.fn(() => shardYml),
}));

vi.mock('./extension', () => ({ crystalConfiguration: { wordPattern: /\w+/ } }));
vi.mock('./problems', () => ({ spawnProblemsTool: vi.fn() }));

let config: Record<string, any>;

vi.mock('vscode', () => ({
	Uri: { file: (p: string) => ({ fsPath: p }), parse: (p: string) => ({ fsPath: p }) },
	Hover: class { constructor(public contents: any) { } },
	MarkdownString: class {
		value = '';
		appendCodeblock(code: string) { this.value += code; return this; }
	},
	workspace: {
		getWorkspaceFolder: () => ({ name: 'myproject', uri: { fsPath: '/home/user/myproject' }, index: 0 }),
		getConfiguration: () => ({ get: (key: string) => config[key], has: () => false }),
		openTextDocument: () => Promise.resolve({}),
	},
	window: {
		createOutputChannel: () => ({ appendLine: vi.fn() }),
		setStatusBarMessage: () => ({ dispose: vi.fn() }),
	},
	languages: {
		createDiagnosticCollection: () => ({ set: vi.fn(), clear: vi.fn(), delete: vi.fn() }),
		registerHoverProvider: vi.fn(),
	},
}));

import { languages } from 'vscode';
import { registerHover } from './hover';
import { compiler_mutex } from './tools';

describe('hover', () => {
	const fileName = '/home/user/myproject/src/unrelated.cr';
	const document = {
		uri: { fsPath: fileName },
		fileName,
		lineAt: () => ({ text: 'foo = 1' }),
		getWordRangeAtPosition: () => undefined,
		getText: () => 'foo',
	} as any;

	const hover = async () => {
		registerHover('crystal', { subscriptions: [] } as any);
		const provider = vi.mocked(languages.registerHoverProvider).mock.lastCall![1];
		// A hover that never settles must fail the test, not hang it
		return await Promise.race([
			provider.provideHover(document, { line: 0, character: 0 } as any, undefined as any),
			new Promise((_, reject) => setTimeout(() => reject(new Error('the hover never finished')), 500)),
		]) as any;
	};

	const works = () => {
		compiler = () => '/usr/bin/crystal\n';
		context = { stdout: JSON.stringify({ status: 'ok', message: '1 possible context found', contexts: [{ foo: 'Int32' }] }) };
		shardYml = undefined;
		config = { flags: '' };
	};

	beforeEach(() => {
		compiler_mutex.cancel();
		compiler_mutex.release();
		works();
	});

	it('shows the type', async () => {
		expect((await hover()).contents.value).toBe('foo : Int32');
	});

	it.each<[string, () => void]>([
		['the compiler is missing', () => { compiler = () => { throw new Error('not found') } }],
		['shard.yml is invalid', () => { shardYml = 'targets: [' }],
		['the file has no entrypoint', () => {
			config.dependencies = true;
			shardYml = 'name: myproject\ntargets:\n  myproject:\n    main: src/main.cr\n';
		}],
		['the output is not JSON', () => { context = { stdout: 'Error: oops' } }],
	])('releases the compiler lock when %s', async (_name, breakIt) => {
		breakIt();
		expect(await hover()).toBeUndefined();
		expect(compiler_mutex.isLocked()).toBe(false);

		works();
		expect((await hover()).contents.value).toBe('foo : Int32');
	});
});
