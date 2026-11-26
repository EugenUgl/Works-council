// Offline check of the settlement-notice filter in the pre-step hook. Not part
// of the shipped bundle: the loop contract is exercised against plain objects.
//
// Regression: a batch made only of worker settlement notices used to be
// rejected, which closed the whole turn as `blocked` before any model request
// and left the chat with no answer.
import assert from 'node:assert/strict';
import { filterPreStep, isUserMessage, turnTelemetry, withoutWorkerNotices } from '../index.js';

const notice = (childId) => ({
	id: `notice-${childId}`,
	role: 'user',
	source: { kind: 'agent-message' },
	content: [{ type: 'text', text: `Background subagent ${childId} finished and will do no more work.` }],
});
const prompt = { id: 'prompt-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Review the file.' }] };

/** Joined text of one message's content blocks. */
function contentOf(message) {
	return message.content.map((block) => block.text).join('');
}
const userPromptText = 'Review the file.';
/** A post-step batch: no user message, so the telemetry line belongs here. */
const telemetryPrompt = { id: 'prompt-2', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'Continue.' }] };
const readNotice = notice('child-read');
const writeNotice = notice('child-write');
const slotTwoNotice = notice('child-read-2');
const foreignNotice = notice('child-foreign');
// `state.workers` is `task -> pool`, not `task -> worker`: since the pool was
// introduced, iterating the map directly would walk pool objects and leave the
// notices of slots 1 and 2 unfiltered.
/**
 * Root state as `track()` builds it, plus the switches the pre-step hook
 * snapshots before calling the pure filter.
 */
function rootState(switches = {}) {
	return {
		workers: new Map([
			['read', { task: 'read', workers: [{ task: 'read', slot: 0, childId: 'child-read' }, { task: 'read', slot: 1, childId: 'child-read-2' }, { task: 'read', slot: 2, childId: undefined }] }],
			['write', { task: 'write', workers: [{ task: 'write', slot: 0, childId: 'child-write' }] }],
		]),
		turn: { startedAt: 0, steps: 0, calls: 0, failures: 0, repeats: 0, lastKey: '', lastResultAt: 0 },
		summaryEnabled: true,
		thinkEnabled: true,
		...switches,
	};
}

const state = rootState();
// 1. Only this root's worker notices are dropped; other messages survive.
assert.deepEqual(withoutWorkerNotices(state, [readNotice, prompt, writeNotice]), [prompt]);
assert.deepEqual(withoutWorkerNotices(state, [readNotice]), [], 'a notice-only batch is empty, never rejected');

// 2. A notice from an unrelated child is left alone.
assert.deepEqual(withoutWorkerNotices(state, [foreignNotice]), [foreignNotice]);

// 2a. A notice from a pool slot other than 0 is dropped too: the filter
//     resolves every member of every pool, not just the head worker.
assert.deepEqual(withoutWorkerNotices(state, [slotTwoNotice, prompt]), [prompt]);

// 3. No tracked workers means nothing is filtered.
assert.deepEqual(withoutWorkerNotices({ workers: new Map() }, [prompt, readNotice]), [prompt, readNotice]);
assert.deepEqual(withoutWorkerNotices(undefined, [prompt]), [prompt]);

// 4. The pre-step filter keeps a notice-only batch as an `enter` decision: the
// loop continues the running turn and the model answers. The batch is no
// longer empty — the telemetry line rides it (D26) — but it is still never a
// refusal, and the rest of the decision survives.
const decision = { kind: 'enter', messages: [readNotice], startsRequestSeries: true };
assert.equal(state.turn.startedAt, 0, 'no turn is open yet');
const before = filterPreStep(state, decision, 1_000);
assert.equal(before.kind, 'enter', 'never rejects the step');
assert.equal(before.startsRequestSeries, true, 'the rest of the decision is preserved');
assert.deepEqual(before.messages, [], 'nothing to report before the first user message');

// 4a. Once the user opens the turn, the same notice-only batch carries the
//     line, stamped with the turn's own start.
assert.equal(filterPreStep(state, { kind: 'enter', messages: [prompt] }, 5_000).messages.length, 1, 'the opening batch carries no line');
const after = filterPreStep(state, decision, 6_000);
assert.equal(after.kind, 'enter');
assert.equal(after.messages.length, 1, 'only the telemetry line is added');
assert.deepEqual(after.messages[0].source, { kind: 'delegate-io-telemetry' });
assert.equal(isUserMessage(after.messages[0]), false, 'telemetry is not user input');
assert.equal(contentOf(after.messages[0]), '[delegate-io: post-step 1 · 0 delegated calls · 0 failures · turn 0:01]');

// 4b. The line is appended to the session as a `user/message` surface event,
//     and the Host validates every such event: a message without a non-empty
//     `id` is rejected with "lacks an identified message" (D27). That refusal
//     failed the session write and left the whole session unloadable, so the
//     identity is part of this contract, not decoration.
assert.match(after.messages[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'the message carries a v4 uuid, not an empty id');
assert.deepEqual(
	Object.keys(after.messages[0]).sort(),
	['content', 'id', 'role', 'source'],
	'the message carries exactly the fields the host accepts',
);

// 5. A batch that carries a user message opens a turn: no line, and the
// counters start from zero.
state.turn.calls = 9;
const opened = filterPreStep(state, { kind: 'enter', messages: [readNotice, prompt] }, 7_000).messages;
assert.equal(opened.length, 1, 'the user batch carries no line');
assert.equal(contentOf(opened[0]), userPromptText);
assert.equal(state.turn.startedAt, 7_000, 'the opening step stamps the turn');
assert.equal(state.turn.calls, 0, 'a new turn starts from zero');

// 6. A post-step batch is rebuilt to carry the line; a user batch keeps identity.
const postStep = { kind: 'enter', messages: [telemetryPrompt] };
assert.notEqual(filterPreStep(state, postStep, 8_000), postStep, 'a post-step gains the line');
const untouched = { kind: 'enter', messages: [prompt] };
assert.equal(filterPreStep(state, untouched, 9_000), untouched, 'a user batch passes by identity');
assert.equal(state.turn.steps, 0, 'an opening step is not counted as a post-step');

// 7. Other decisions and unknown roots pass through untouched.
const rejected = { kind: 'reject' };
assert.equal(filterPreStep(state, rejected), rejected);
assert.equal(filterPreStep(undefined, decision), decision);
assert.equal(filterPreStep(state, null), null);

// 8. The telemetry line reports counters and nothing else. A recommendation
//    here would decide for the model, which is exactly what D26 forbids.
const counted = rootState();
counted.turn = { startedAt: 1_000, steps: 3, calls: 12, failures: 2, repeats: 1, lastKey: '', lastResultAt: 0 };
const line = turnTelemetry(counted, 251_000);
assert.equal(line, '[delegate-io: post-step 3 · 12 delegated calls · 2 failures · turn 4:10 · 1 repeat of the same arguments]');
assert.doesNotMatch(line, /delegate_think|you should|need to|consider/i, 'the line must not advise or decide');

// 9. Singular forms, zero failures, and a turn that has not started.
const single = rootState();
single.turn = { startedAt: 60_000, steps: 1, calls: 1, failures: 0, repeats: 0, lastKey: '', lastResultAt: 0 };
assert.equal(turnTelemetry(single, 61_000), '[delegate-io: post-step 1 · 1 delegated call · 0 failures · turn 0:01]');
assert.equal(turnTelemetry(rootState(), 0), '', 'a turn that has not started has no line');

// 10. Both switches gate the line. A line shown while the thinker is off
//     would invite the model to a tool it does not have (D16).
const offBySummary = rootState({ summaryEnabled: false });
offBySummary.turn = { ...counted.turn };
const noSummary = filterPreStep(offBySummary, { kind: 'enter', messages: [telemetryPrompt] }, 251_000);
assert.deepEqual(noSummary.messages, [telemetryPrompt], 'no line when the summary is off');
const offByThinker = rootState({ thinkEnabled: false });
offByThinker.turn = { ...counted.turn };
const noThinker = filterPreStep(offByThinker, { kind: 'enter', messages: [telemetryPrompt] }, 251_000);
assert.deepEqual(noThinker.messages, [telemetryPrompt], 'no line when the thinker is off');

// 11. A broken telemetry build is logged and the step still runs without the
//     line: a missing summary may never silence the turn (rule 5).
// 11. A broken telemetry build is logged and the step still runs without the
//     line: a missing summary may never silence the turn (rule 5).
const broken = rootState();
broken.turn = { startedAt: 1_000, steps: 1, calls: 1, failures: 0, repeats: 0, lastKey: '', lastResultAt: 0 };
const warned = [];
broken.agent = { ctx: { logger: { warn: (...args) => warned.push(args) } } };
// A throwing turn object stands in for any bug inside the line builder. The
// getter is the first field the builder reads, so it fires the failure.
const poison = {};
Object.defineProperty(poison, 'startedAt', {
	get() {
		throw new Error('boom');
	},
});
broken.turn = poison;
const survivor = filterPreStep(broken, { kind: 'enter', messages: [telemetryPrompt] }, 251_000);
assert.equal(survivor.kind, 'enter', 'the step is never refused');
assert.deepEqual(survivor.messages, [telemetryPrompt], 'the batch survives a broken line');
assert.equal(warned.length, 1, 'the failure is logged, not swallowed (rule 5)');

// 12. The step number advances once per post-step and restarts with a new turn.
//     The first post-step is 1, not 2: the counter counts steps after a tool
//     result, and the opening user step is not one of them.
{
	const seq = rootState();
	seq.turn = { startedAt: 1_000, steps: 0, calls: 0, failures: 0, repeats: 0, lastKey: '', lastResultAt: 0 };
	const lines = [];
	for (let step = 0; step < 3; step += 1) {
		const out = filterPreStep(seq, { kind: 'enter', messages: [telemetryPrompt] }, 2_000 + step * 1_000);
		lines.push(contentOf(out.messages[out.messages.length - 1]));
	}
	assert.match(lines[0], /post-step 1 ·/);
	assert.match(lines[1], /post-step 2 ·/);
	assert.match(lines[2], /post-step 3 ·/);
	// A new user message restarts the count and the clock.
	filterPreStep(seq, { kind: 'enter', messages: [prompt] }, 10_000);
	const restarted = filterPreStep(seq, { kind: 'enter', messages: [telemetryPrompt] }, 11_000);
	const line = contentOf(restarted.messages[restarted.messages.length - 1]);
	assert.match(line, /post-step 1 ·/);
	assert.match(line, /turn 0:01/);
}

// 13. Two lines are two distinct messages: the identity is minted per message,
//     not once per session. A shared id would make the second append collide
//     with the first in the session surface (D27).
{
	const ids = [];
	const seq = rootState();
	for (let step = 0; step < 2; step += 1) {
		seq.turn = { startedAt: 1_000, steps: step, calls: 0, failures: 0, repeats: 0, lastKey: '', lastResultAt: 0 };
		const out = filterPreStep(seq, { kind: 'enter', messages: [telemetryPrompt] }, 2_000);
		ids.push(out.messages[out.messages.length - 1].id);
	}
	assert.equal(typeof ids[0], 'string', 'the first line is identified');
	assert.notEqual(ids[0], ids[1], 'each line gets its own identity');
}
console.log('delegate-io: all offline checks passed');
