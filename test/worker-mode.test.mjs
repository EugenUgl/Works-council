// Regression: a resident worker follows the parent's sandbox mode.
//
// The delegation seed in `dsh-subagent` copies the parent's sandbox mode onto
// the child exactly once, when the child session is created — its own JSDoc
// says so ("a later parent switch belongs to the parent's future, not to this
// child"). That is correct for a one-shot delegate and wrong for a resident
// worker: delegate-io keeps one long-lived child per slot and deliberately
// re-uses it across parent permission switches, so a parent that switched
// modes left every worker running under the mode captured at creation.
//
// The observer was there all along — `environmentOf` already folds the mode
// into its snapshot and `refreshWorkerEnvironment` already runs on every call
// — but the re-pin applied only the working directory. This test pins the
// missing half: the worker's own log must receive a `sandbox/mode` event
// carrying the parent's current mode, so `sandboxPolicy.resolve()` (which
// reads the child's last `sandbox/mode`) agrees with the parent.
import assert from 'node:assert/strict';
import { apply } from '../index.js';

/** Build a stub Host context where the parent's mode can be switched mid-run. */
function harness(config, options = {}) {
	const handlers = new Map();
	const globalTools = new Map();
	const rootTools = new Map();
	const log = { activations: 0, sends: 0, drains: [], children: [] };
	const liveAgents = new Map();

	// The parent's mode lives here so a test can switch it between calls, the
	// way the `/permission` switch writes a `sandbox/mode` event on the root.
	const policy = { mode: options.mode ?? 'read-only' };
	// Mirrors `dsh-sandbox-policy`: a session's effective mode is its own last
	// `sandbox/mode` event, folded over the deployment default.
	const childModes = new Map();

	const realRead = {
		name: 'read',
		description: 'Read a file.',
		parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
		output: {
			schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
			render: (_args, value) => [{ type: 'text', text: value.text }],
		},
		async execute(args) {
			return { text: `direct:${args.file_path}` };
		},
	};

	const root = {
		id: 'agent-root',
		session: { header: { origin: 'root', cwd: options.cwd ?? 'C:\\ws' } },
		ctx: {
			tools: {
				register(tool) {
					rootTools.set(tool.name, tool);
					return () => rootTools.delete(tool.name);
				},
			},
			effect(fn) {
				fn();
			},
		},
		model: { current: () => ({ provider: 'p', model: 'm' }) },
	};

	function emit(childId, event) {
		for (const listener of handlers.get('session/event') ?? []) listener({ id: childId }, event);
	}

	const ctx = {
		logger: { info() {}, warn() {} },
		get(name) {
			if (name === 'settings') return { configure() {}, describe: () => [] };
			if (name === 'sandboxPolicy') {
				return {
					// The root's mode is the switchable one; any other session folds
					// its own `sandbox/mode` events, exactly like dsh-sandbox-policy.
					resolve: ({ session } = {}) => {
						// The deployed Host answers with no mode for a delegated
						// session; `blindChildResolve` reproduces that, because the
						// drift check must not depend on the child answering (D36).
						if (session !== undefined && session !== root.session && options.blindChildResolve === true) {
							return { mode: '' };
						}
						if (session === root.session) return { mode: policy.mode };
						const events = session === undefined ? undefined : childModes.get(session.id);
						return { mode: events?.at(-1)?.mode ?? policy.mode };
					},
				};
			}
			if (name === 'workingDirectory') {
				return {
					set(child, cwd) {
						child.session.header.cwd = cwd;
					},
				};
			}
			if (name === 'tokenMeter') {
				return { measure: (session) => ({ surfaceTokens: session.surface ?? 0 }), contextPressure: () => ({}) };
			}
			if (name === 'compaction') return { async compactNow() { return {}; } };
			return undefined;
		},
		on(event, listener) {
			handlers.set(event, [...(handlers.get(event) ?? []), listener]);
		},
		effect(fn) {
			fn();
		},
		tools: {
			register(tool) {
				globalTools.set(tool.name, tool);
				return () => globalTools.delete(tool.name);
			},
			get(name) {
				return name === 'read' ? realRead : globalTools.get(name);
			},
		},
		agents: {
			list: () => [root, ...liveAgents.values()],
			get: (id) => liveAgents.get(id),
		},
		subagents: {
			async startActivation(spec) {
				log.activations += 1;
				const childId = `child-${log.activations}`;
				log.children.push(childId);
				// The real seed appends the parent's mode at creation; a child
				// created under `danger-full-access` starts there.
				childModes.set(childId, [{ mode: policy.mode, source: 'delegation' }]);
				liveAgents.set(childId, {
					id: childId,
					status: 'idle',
					session: {
						id: childId,
						header: { cwd: spec?.cwd ?? options.cwd ?? 'C:\\ws' },
						// Records every event the plugin appends to the child's log.
						append(type, data) {
							if (type === 'sandbox/mode') childModes.get(childId).push({ ...data });
						},
					},
				});
				const result = new Promise((resolve) => {
					setImmediate(() => {
						emit(childId, { type: 'tool/result', data: { message: { content: [{ type: 'text', text: `first:${childId}` }] } } });
						resolve({ stopReason: 'completed' });
					});
				});
				return { childId, messageId: `message-${log.activations}`, result, dispose: async () => {} };
			},
			async sendMessage(_sender, childId) {
				log.sends += 1;
				emit(childId, { type: 'tool/result', data: { message: { content: [{ type: 'text', text: `next:${childId}` }] } } });
				emit(childId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
				return 'message-1';
			},
			interrupt() {},
			async drainChildren(_parent, childIds) {
				log.drains.push(...childIds);
				for (const id of childIds) liveAgents.delete(id);
			},
		},
	};

	apply(ctx, config);
	return { root, rootTools, globalTools, liveAgents, log, childModes, policy };
}

function call(shadow, root, args) {
	return shadow.execute(args, { agent: root, signal: new AbortController().signal });
}

// 1. A parent switch after the worker started reaches the worker's log.
{
	const h = harness({ readEnabled: true }, { mode: 'read-only' });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });

	assert.deepEqual(
		h.childModes.get('child-1').map((event) => event.mode),
		['read-only'],
		'a fresh worker starts under the parent mode it was created with',
	);

	// The user switches the root to a wider mode, then keeps working.
	h.policy.mode = 'danger-full-access';
	await call(read, h.root, { file_path: 'b.txt' });

	const events = h.childModes.get('child-1');
	assert.equal(events.at(-1).mode, 'danger-full-access', 'the resident worker follows the parent mode switch');
	assert.equal(events.at(-1).source, 'delegation', 'the mode travels as a delegation seed, not a runtime switch');
	assert.equal(h.log.activations, 1, 'the worker is re-pinned, not restarted');
	assert.equal(h.log.drains.length, 0, 'no session was released for the switch');
}

// 2. Narrowing travels too — the seed must not be one-way.
{
	const h = harness({ readEnabled: true }, { mode: 'danger-full-access' });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });

	h.policy.mode = 'workspace-write';
	await call(read, h.root, { file_path: 'b.txt' });

	assert.equal(h.childModes.get('child-1').at(-1).mode, 'workspace-write', 'a narrower switch also reaches the worker');
}

// 3. No switch, no event: an unchanged environment must not grow the log.
{
	const h = harness({ readEnabled: true }, { mode: 'workspace-write' });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });
	await call(read, h.root, { file_path: 'b.txt' });
	await call(read, h.root, { file_path: 'c.txt' });

	assert.equal(h.childModes.get('child-1').length, 1, 'only the creation seed is on the log');
}

// 4. Only the mode switch triggers the seed: a cwd change writes no mode event.
{
	const h = harness({ readEnabled: true }, { mode: 'read-only', cwd: 'C:\\one' });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });

	h.root.session.header.cwd = 'C:\\two';
	await call(read, h.root, { file_path: 'b.txt' });

	const env = h.liveAgents.get('child-1');
	assert.equal(env.session.header.cwd, 'C:\\two', 'the cwd still follows the parent');
	assert.equal(h.childModes.get('child-1').length, 1, 'an unchanged mode is not re-seeded');
}

// 5. A session that refuses the append does not fail the delegated call.
{
	const h = harness({ readEnabled: true }, { mode: 'read-only' });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });

	// A detached or read-only log: the re-pin must degrade, not throw.
	h.liveAgents.get('child-1').session.append = () => {
		throw new Error('log detached');
	};
	h.policy.mode = 'danger-full-access';
	const answer = await call(read, h.root, { file_path: 'b.txt' });
	assert.ok(answer !== undefined, 'the delegated call still returns a result');
	assert.equal(h.log.activations, 1, 'the worker was not replaced because of a refused append');
}

// 6. A refused append is retried on the next job, not written off.
//
//    The cache that suppresses repeat appends is also the thing that hid this:
//    `refreshWorkerEnvironment` stored the new environment *before* the append
//    was proven, so one throw left the worker pinned to `read-only` for the
//    rest of its life — with the plugin believing the mode had been applied.
//    The symptom is exactly the one that started this: `write` works (its
//    worker's mode landed) while every `pwsh` command fails to write a file,
//    because the `shell` worker still holds the mode it was born under. The
//    cache must never report a mode that did not reach the child's log.
{
	const h = harness({ readEnabled: true }, { mode: 'read-only' });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });

	// One transient failure while the parent widens.
	const child = h.liveAgents.get('child-1');
	const append = child.session.append;
	child.session.append = () => {
		throw new Error('log busy');
	};
	h.policy.mode = 'danger-full-access';
	await call(read, h.root, { file_path: 'b.txt' });
	assert.equal(h.childModes.get('child-1').at(-1).mode, 'read-only', 'the refused append changed nothing');

	// The log recovers; the next job must apply the mode it failed to apply.
	child.session.append = append;
	await call(read, h.root, { file_path: 'c.txt' });
	assert.equal(
		h.childModes.get('child-1').at(-1).mode,
		'danger-full-access',
		'the re-pin is retried after a failed append instead of being written off',
	);
}

// 7. A mode that cannot be written onto the log replaces the worker (D35).
//
//    Best-effort append is not enough when it fails for good: the worker then
//    serves every later call under the sandbox it was born with, and the only
//    visible symptom is "permission denied" on every command — indistinguishable
//    from a broken filesystem. A fresh session is seeded with the parent's mode
//    at creation, so replacing is the guaranteed repair. Two refusals, then
//    replacement; the next call runs in a worker born under the right mode.
{
	const h = harness({ readEnabled: true }, { mode: 'read-only' });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });
	assert.equal(h.childModes.get('child-1').at(-1).mode, 'read-only');

	h.liveAgents.get('child-1').session.append = () => {
		throw new Error('log detached');
	};
	h.policy.mode = 'danger-full-access';

	// First attempt: warned, not yet replaced.
	await call(read, h.root, { file_path: 'b.txt' });
	assert.equal(h.log.activations, 1, 'one refusal is not enough to throw the history away');
	assert.equal(h.childModes.get('child-1').at(-1).mode, 'read-only');

	// Second attempt: the worker is replaced instead of serving under `read-only`.
	await call(read, h.root, { file_path: 'c.txt' });
	assert.equal(h.log.activations, 2, 'the second refusal starts a fresh session');
	assert.deepEqual(h.log.drains, ['child-1'], 'the stale session is released');
	assert.equal(
		h.childModes.get('child-2').at(-1).mode,
		'danger-full-access',
		'the new worker is born under the parent mode, without needing the append',
	);
}

// 8. The drift check must not depend on the child answering (D36).
//
//    The deployed Host returns no mode for a delegated session, so every
//    comparison was `''` against the parent and reported "in sync": the
//    replacement rule was inert in production while its tests passed, because
//    the stub answered for any session. Here the stub is blind for children,
//    exactly like the Host, and the worker is still replaced after two refusals
//    — the plugin's own `pinnedMode` is the witness.
{
	const h = harness({ readEnabled: true }, { mode: 'read-only', blindChildResolve: true });
	const read = h.rootTools.get('read');
	await call(read, h.root, { file_path: 'a.txt' });

	const status = h.globalTools.get('delegate_io_status');
	const before = await status.execute({}, { agent: h.root, signal: new AbortController().signal });
	const shellish = before.agents[0].workers.find((worker) => worker.task === 'read' && worker.childId !== null);
	assert.equal(shellish.sandboxInSync, true, 'a fresh worker matches the parent it was born under');
	assert.equal(shellish.sandboxMode, 'read-only', 'the mode is known even though the child answers nothing');

	h.liveAgents.get('child-1').session.append = () => {
		throw new Error('log detached');
	};
	h.policy.mode = 'danger-full-access';

	await call(read, h.root, { file_path: 'b.txt' });
	const drifted = await status.execute({}, { agent: h.root, signal: new AbortController().signal });
	const row = drifted.agents[0].workers.find((worker) => worker.task === 'read' && worker.childId !== null);
	assert.equal(row.sandboxInSync, false, 'the drift is visible without asking the child');
	assert.equal(row.sandboxMode, 'read-only', 'the stale mode is named');
	assert.equal(row.parentSandboxMode, 'danger-full-access', 'and so is the parent mode');

	await call(read, h.root, { file_path: 'c.txt' });
	assert.equal(h.log.activations, 2, 'the second refusal replaces the worker even with a blind child');
}

console.log('delegate-io: worker sandbox mode propagation checks passed');
