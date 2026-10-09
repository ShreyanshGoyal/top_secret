import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelRunAgent } from '../channel-run-agent.js';
import { builtInAgentFor, scriptedToolModel } from './fake-model.js';

const demoTool = { name: 'demo_tool', description: 'A local channel tool.', parameters: { type: 'object', properties: {} } };

function appendToolResult(agent: { addMessage: ChannelRunAgent['addMessage'] }) {
  agent.addMessage({ id: 'tool_result_1', role: 'tool', toolCallId: 'call_1', content: JSON.stringify({ ok: true }) });
}

describe('ChannelRunAgent (direct transport agent facade)', () => {
  it('reproduces the BuiltInAgent same-tick re-entry failure on the pinned runtime', async () => {
    const { model } = scriptedToolModel({ toolName: 'demo_tool', toolArgs: {}, answer: 'done' });
    const plain = builtInAgentFor(model)('thread_plain');

    await plain.runAgent({ tools: [demoTool], context: [] });
    appendToolResult(plain);

    await assert.rejects(
      () => plain.runAgent({ tools: [], context: [] }),
      /Agent is already running/,
    );
  });

  it('continues after a tool result with transcript and state intact', async () => {
    const scripted = scriptedToolModel({ toolName: 'demo_tool', toolArgs: {}, answer: 'The tool result was handled.' });
    const agent = new ChannelRunAgent(builtInAgentFor(scripted.model), 'thread_channel');
    agent.setState({ phase: 'before-continuation' });

    await agent.runAgent({ tools: [demoTool], context: [] });
    appendToolResult(agent);
    await agent.runAgent({ tools: [], context: [] });

    assert.equal(scripted.prompts.length, 2);
    assert.ok(scripted.prompts[1].some((message) => message.role === 'tool'), 'the continuation saw the tool result');
    assert.match(JSON.stringify(scripted.prompts[1]), /before-continuation/);
    const last = agent.messages.at(-1);
    assert.equal(last?.role, 'assistant');
    assert.equal(last?.content, 'The tool result was handled.');
  });

  it('keeps its inner-agent factory across clone() and gives the clone no active run', async () => {
    const scripted = scriptedToolModel({ toolName: 'demo_tool', toolArgs: {}, answer: 'cloned answer' });
    const original = new ChannelRunAgent(builtInAgentFor(scripted.model), 'thread_original');
    const cloned = original.clone();

    assert.ok(cloned instanceof ChannelRunAgent);
    assert.notEqual(cloned, original);
    await cloned.runAgent({ tools: [demoTool], context: [] });
    appendToolResult(cloned);
    await cloned.runAgent({ tools: [], context: [] });
    assert.equal(cloned.messages.at(-1)?.content, 'cloned answer');
  });

  it('forwards abortRun to the active inner agent', async () => {
    let innerAborted = 0;
    const scripted = scriptedToolModel({ toolName: 'demo_tool', toolArgs: {}, answer: 'never', streamMs: 200 });
    const factory = builtInAgentFor(scripted.model);
    const agent = new ChannelRunAgent((threadId) => {
      const inner = factory(threadId);
      const abort = inner.abortRun.bind(inner);
      inner.abortRun = () => {
        innerAborted += 1;
        abort();
      };
      return inner;
    }, 'thread_abort');

    const run = agent.runAgent({ tools: [demoTool], context: [] }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    agent.abortRun();
    await run;

    assert.ok(innerAborted >= 1, 'abort reached the inner agent');
  });
});
