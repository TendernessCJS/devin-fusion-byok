'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createStreamProcessor } = require('../src/protocol/stream-processor.cjs');
const { fields, str, num } = require('../src/protocol/wire.cjs');

const id = 'req-1', uid = 'model-1';
const collector = () => {
  const frames = [];
  return { emit: async frame => { frames.push(frame); }, frames };
};
const texts = frames => frames.map(frame => str(frame, 3)).filter(Boolean);
const stops = frames => frames.filter(frame => num(frame, 5) > 0 && str(frame, 3) === '');

test('text and thinking deltas emit in order for the chat lane', async () => {
  const { emit, frames } = collector();
  const stream = createStreamProcessor({ id, uid, chat: true, emit });
  const event = delta => stream.event({ type: 'message', data: { choices: [{ index: 0, delta }] } });
  await event({ content: 'he' });
  await event({ reasoning_content: 'r' });
  await event({ content: 'llo' });
  await event({ content: '' });
  await stream.event({ type: 'message', data: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } });
  const done = await stream.finish();
  assert.deepEqual(done, { toolNames: [], toolIds: [] });
  assert.equal(frames.length, 4);
  assert.equal(str(frames[0], 3), 'he');
  assert.equal(str(frames[1], 9), 'r', 'the second frame is the thinking delta');
  assert.equal(str(frames[2], 3), 'llo');
  assert.equal(num(frames[3], 5), 2);
  assert.equal(str(frames[3], 23), uid);
  assert.ok(frames.every(frame => str(frame, 1) === id));
});

test('a done-only message validates its prefix and a mismatch throws', async () => {
  const { emit, frames } = collector();
  const stream = createStreamProcessor({ id, uid, chat: false, emit });
  await stream.event({ type: 'response.output_item.added', data: { output_index: 0, item: { type: 'message' } } });
  await stream.event({ type: 'response.output_text.delta', data: { output_index: 0, content_index: 0, delta: 'he' } });
  await assert.rejects(
    stream.event({ type: 'response.output_text.done', data: { output_index: 0, content_index: 0, text: 'goodbye' } }),
    error => error.code === 'upstream_text_mismatch');
  await stream.event({ type: 'response.output_text.done', data: { output_index: 0, content_index: 0, text: 'hello' } });
  await stream.event({ type: 'response.completed', data: { response: { status: 'completed' } } });
  await stream.finish();
  assert.equal(frames.length, 3);
  assert.deepEqual(texts(frames), ['he', 'llo'], 'the done tail emits only the delta after the earlier prefix');
  assert.equal(num(frames[2], 5), 2);
});

test('parallel tool calls emit one ordered tool chunk with verbatim arguments', async () => {
  const { emit, frames } = collector();
  const stream = createStreamProcessor({ id, uid, chat: false, emit });
  const args0 = '{ "a" : 1 }', args1 = '{"b":[1,2]}';
  for (const [index, callId, name, args] of [[1, 'c2', 'beta', args1], [0, 'c1', 'alpha', args0]]) {
    await stream.event({ type: 'response.output_item.done', data: { output_index: index,
      item: { type: 'function_call', id: callId, call_id: callId, name, arguments: args } } });
  }
  await stream.event({ type: 'response.completed', data: { response: { status: 'completed' } } });
  const done = await stream.finish();
  assert.deepEqual(done, { toolNames: ['alpha', 'beta'], toolIds: ['c1', 'c2'] });
  assert.equal(frames.length, 2);
  const tools = fields(frames[0], 6).map(field => ({
    id: str(field.value, 1), name: str(field.value, 2), args: str(field.value, 3), custom: num(field.value, 6) }));
  assert.deepEqual(tools, [
    { id: 'c1', name: 'alpha', args: args0, custom: 0 },
    { id: 'c2', name: 'beta', args: args1, custom: 0 }]);
  assert.equal(num(frames[1], 5), 10);
});

test('an output-index delta rejoins a tool call first seen only by item id', async () => {
  const { emit } = collector();
  const stream = createStreamProcessor({ id, uid, chat: false, emit });
  await stream.event({ type: 'response.output_item.added', data: {
    item: { type: 'function_call', id: 'fc0', call_id: 'call-0', name: 'lookup' } } });
  await stream.event({ type: 'response.function_call_arguments.delta', data: {
    output_index: 0, item_id: 'fc0', delta: '{"q":"x"}' } });
  await stream.event({ type: 'response.completed', data: { response: { status: 'completed', output: [] } } });
  const done = await stream.finish();
  assert.deepEqual(done, { toolNames: ['lookup'], toolIds: ['call-0'] });
});

test('signature and redacted-thinking markers do not count as output', async () => {
  const { emit, frames } = collector();
  const stream = createStreamProcessor({ id, uid, chat: true, emit });
  await stream.event({ type: 'message', data: { choices: [{ index: 0, delta: { signature: 'sig', thinking_redacted: true } }] } });
  await stream.event({ type: 'message', data: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } });
  await assert.rejects(stream.finish(), error => error.code === 'upstream_empty_output');
  assert.equal(frames.length, 2);
  assert.equal(str(frames[0], 10), 'sig');
  assert.equal(num(frames[1], 11), 1);
});

test('finish without a terminal event throws upstream_stream_incomplete', async () => {
  const { emit } = collector();
  const stream = createStreamProcessor({ id, uid, chat: false, emit });
  await stream.event({ type: 'response.output_text.delta', data: { output_index: 0, content_index: 0, delta: 'hi' } });
  await assert.rejects(stream.finish(), error => error.code === 'upstream_stream_incomplete');
});

test('a repeated finish returns the cached result and emits no more frames', async () => {
  const { emit, frames } = collector();
  const stream = createStreamProcessor({ id, uid, chat: true, emit });
  await stream.event({ type: 'message', data: { choices: [{ index: 0, delta: { content: 'hi' } }] } });
  await stream.event({ type: 'message', data: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } });
  const first = await stream.finish();
  const size = frames.length;
  const second = await stream.finish();
  assert.equal(second, first);
  assert.equal(frames.length, size);
});

const MiB = 1024 * 1024;
const bigArgs = bytes => '{"x":"' + 'a'.repeat(bytes - 8) + '"}';
const ARGS_16M = bigArgs(16 * MiB);
const chatToolDelta = (argumentsDelta, index = 0) => ({ type: 'message',
  data: { choices: [{ index: 0, delta: { tool_calls: [{ index, id: 'c' + index, function: { name: 'x', arguments: argumentsDelta } }] } }] } });
const chatTerminal = { type: 'message', data: { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] } };
const oversize = async (promise, detail) => assert.rejects(promise,
  error => error.code === 'upstream_invalid_tool' && error.detail === detail,
  `expected upstream_invalid_tool/${detail}`);

test('exactly 16 MiB of arguments succeeds, one byte more is refused', async () => {
  const { emit } = collector();
  const stream = createStreamProcessor({ id, uid, chat: true, emit, declaredTools: new Set(['x']) });
  assert.equal(Buffer.byteLength(ARGS_16M), 16 * MiB);
  await stream.event(chatToolDelta(ARGS_16M));
  await stream.event(chatTerminal);
  const done = await stream.finish();
  assert.deepEqual(done.toolNames, ['x']);

  const over = createStreamProcessor({ id, uid, chat: true, emit: async () => {}, declaredTools: new Set(['x']) });
  await oversize(over.event(chatToolDelta('{"x":"' + 'a'.repeat(16 * MiB - 8 + 1) + '"}')), 'arguments-too-large');
});

test('the budget is cumulative across frames of one call', async () => {
  const stream = createStreamProcessor({ id, uid, chat: true, emit: async () => {}, declaredTools: new Set(['x']) });
  const half = 'a'.repeat(8 * MiB);
  await stream.event(chatToolDelta('{"x":"' + half));
  await oversize(stream.event(chatToolDelta(half + 'aa')), 'arguments-too-large');
});

test('multi-byte UTF-8 is measured in bytes, not characters', async () => {
  const stream = createStreamProcessor({ id, uid, chat: true, emit: async () => {}, declaredTools: new Set(['x']) });
  const wide = '{"x":"' + '界'.repeat(6 * MiB) + '"}';
  assert.ok(wide.length < 16 * MiB, 'character count stays under the limit');
  assert.ok(Buffer.byteLength(wide) > 16 * MiB, 'byte count exceeds it');
  await oversize(stream.event(chatToolDelta(wide)), 'arguments-too-large');

  const pair = createStreamProcessor({ id, uid, chat: true, emit: async () => {}, declaredTools: new Set(['x']) });
  await pair.event(chatToolDelta('{"x":"' + 'a'.repeat(16 * MiB - 12)));
  await pair.event(chatToolDelta('\ud83d'));
  await pair.event(chatToolDelta('\ude00'));
  await pair.event(chatToolDelta('"}'));
  await pair.event(chatTerminal);
  const joined = await pair.finish();
  assert.deepEqual(joined.toolNames, ['x'], 'a surrogate pair split across deltas measures as its joined bytes');
});

test('four 16 MiB calls reach exactly 64 MiB, a fifth byte is refused', async () => {
  const stream = createStreamProcessor({ id, uid, chat: true, emit: async () => {}, declaredTools: new Set(['x']) });
  for (const index of [0, 1, 2, 3]) await stream.event(chatToolDelta(ARGS_16M, index));
  await oversize(stream.event(chatToolDelta('{', 4)), 'arguments-total-too-large');
});

test('a done echoing the accumulated delta is not double-counted', async () => {
  const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
  for (const index of [0, 1]) {
    await stream.event({ type: 'response.output_item.added', data: { output_index: index,
      item: { type: 'function_call', id: 'fc' + index, call_id: 'c' + index, name: 'x' } } });
    await stream.event({ type: 'response.function_call_arguments.delta', data: { output_index: index, item_id: 'fc' + index, delta: ARGS_16M } });
    await stream.event({ type: 'response.function_call_arguments.done', data: { output_index: index, item_id: 'fc' + index, arguments: ARGS_16M } });
  }
  await stream.event({ type: 'response.output_item.added', data: { output_index: 2,
    item: { type: 'function_call', id: 'fc2', call_id: 'c2', name: 'x' } } });
  await stream.event({ type: 'response.function_call_arguments.delta', data: { output_index: 2, item_id: 'fc2', delta: ARGS_16M } });
});

test('a shorter replacement snapshot releases the total budget', async () => {
  const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
  for (const index of [0, 1, 2, 3]) {
    await stream.event({ type: 'response.output_item.added', data: { output_index: index,
      item: { type: 'function_call', id: 'fc' + index, call_id: 'c' + index, name: 'x' } } });
    await stream.event({ type: 'response.function_call_arguments.done', data: { output_index: index, item_id: 'fc' + index, arguments: ARGS_16M } });
  }
  const small = bigArgs(1 * MiB);
  await stream.event({ type: 'response.function_call_arguments.done', data: { output_index: 3, item_id: 'fc3', arguments: small } });
  await stream.event({ type: 'response.output_item.added', data: { output_index: 4,
    item: { type: 'function_call', id: 'fc4', call_id: 'c4', name: 'x' } } });
  await stream.event({ type: 'response.function_call_arguments.done', data: { output_index: 4, item_id: 'fc4', arguments: bigArgs(15 * MiB) } });
});

test('snapshots cannot bypass the limit: item.done and terminal full output', async () => {
  const over = bigArgs(16 * MiB + 8);
  {
    const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
    await oversize(stream.event({ type: 'response.output_item.done', data: { output_index: 0,
      item: { type: 'function_call', id: 'fc0', call_id: 'c0', name: 'x', arguments: over } } }), 'arguments-too-large');
  }
  {
    const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
    await oversize(stream.event({ type: 'response.completed', data: { response: { status: 'completed',
      output: [{ type: 'function_call', id: 'fc0', call_id: 'c0', name: 'x', arguments: over }] } } }), 'arguments-too-large');
  }
  {
    const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
    await oversize(stream.event({ type: 'response.incomplete', data: { response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'function_call', id: 'fc0', call_id: 'c0', name: 'x', arguments: over }] } } }), 'arguments-too-large');
  }
  {
    const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
    await oversize(stream.event({ type: 'response.output_item.added', data: { output_index: 0,
      item: { type: 'function_call', id: 'fc0', call_id: 'c0', name: 'x', arguments: over } } }), 'arguments-too-large');
  }
});

test('custom tool input and the legacy function_call lane are covered', async () => {
  const over = bigArgs(16 * MiB + 8);
  {
    const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
    await oversize(stream.event({ type: 'response.custom_tool_call_input.done', data: { output_index: 0, item_id: 'ct0', input: over } }), 'arguments-too-large');
  }
  {
    const stream = createStreamProcessor({ id, uid, chat: false, emit: async () => {}, declaredTools: new Set(['x']) });
    await stream.event({ type: 'response.output_item.added', data: { output_index: 0,
      item: { type: 'custom_tool_call', id: 'ct0', call_id: 'c0', name: 'x' } } });
    await oversize(stream.event({ type: 'response.custom_tool_call_input.delta', data: { output_index: 0, item_id: 'ct0', delta: over } }), 'arguments-too-large');
  }
  {
    const stream = createStreamProcessor({ id, uid, chat: true, emit: async () => {}, declaredTools: new Set(['x']) });
    await oversize(stream.event({ type: 'message', data: { choices: [{ index: 0,
      delta: { function_call: { name: 'x', arguments: over } } }] } }), 'arguments-too-large');
  }
});

test('a refused append leaves the call and the ledger untouched', async () => {
  const { emit, frames } = collector();
  const stream = createStreamProcessor({ id, uid, chat: false, emit, declaredTools: new Set(['x']) });
  await stream.event({ type: 'response.output_item.added', data: { output_index: 0,
    item: { type: 'function_call', id: 'fc0', call_id: 'c0', name: 'x' } } });
  await stream.event({ type: 'response.function_call_arguments.delta', data: { output_index: 0, item_id: 'fc0', delta: ARGS_16M } });
  await oversize(stream.event({ type: 'response.function_call_arguments.delta', data: { output_index: 0, item_id: 'fc0', delta: 'x' } }), 'arguments-too-large');
  await stream.event({ type: 'response.function_call_arguments.done', data: { output_index: 0, item_id: 'fc0', arguments: ARGS_16M } });
  await stream.event({ type: 'response.completed', data: { response: { status: 'completed' } } });
  const done = await stream.finish();
  assert.deepEqual(done.toolNames, ['x'], 'a legal done and the finish still succeed after the refusal');
  const tools = fields(frames[0], 6).map(field => ({ name: str(field.value, 2), args: str(field.value, 3) }));
  assert.equal(tools[0].args, ARGS_16M, 'the arguments carry neither the refused byte nor corruption');
});

test('normal-size tool calls keep their exact prior accounting semantics', async () => {
  const { emit, frames } = collector();
  const stream = createStreamProcessor({ id, uid, chat: true, emit, declaredTools: new Set(['x']) });
  await stream.event(chatToolDelta('{"cmd":"ls"}'));
  await stream.event(chatTerminal);
  const done = await stream.finish();
  assert.deepEqual(done.toolNames, ['x']);
  const tools = fields(frames[0], 6).map(field => ({ name: str(field.value, 2), args: str(field.value, 3) }));
  assert.deepEqual(tools, [{ name: 'x', args: '{"cmd":"ls"}' }]);
});
