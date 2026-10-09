/**
 * End-to-end check of the direct transport: the real `createSlackChannel` handlers, tools and
 * Channels run loop, driven through a fake platform adapter (no Slack socket) and a scripted model
 * (no provider). Each control case shows the failure the direct wiring exists to prevent.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { FakeAdapter, type RunRenderer } from '@copilotkit/channels';
import type {
  ActionReceipt,
  ApplicationPort,
  InboundEvent,
  IngestReceipt,
  OwnerAction,
  PublicationReceipt,
  ThreadRef,
  ThreadView,
} from '@accord/contracts';
import { createSlackChannel } from '../channel.js';
import type { ChannelAppConfig } from '../config.js';
import { directSlackTransport } from '../direct-transport.js';
import { builtInAgentFor, scriptedToolModel, type ScriptedModel } from './fake-model.js';

const TEAM = 'T0ACCORD';
const CHANNEL = 'C0ACCORD';
const ROOT = '1757635200.000100';
const OWNER = 'U0OWNER';

const config: ChannelAppConfig = {
  transport: 'direct',
  intelligenceApiKey: '',
  channelCode: '',
  slackBotToken: 'xoxb-test',
  slackAppToken: 'xapp-test',
  teamId: TEAM,
  channelId: CHANNEL,
  ownerUserId: OWNER,
  // Nothing listens here: the semantic indexing queue fails fast and is best effort by design.
  databaseUrl: 'postgres://accord:accord@127.0.0.1:9/accord',
  botUserId: 'U0BOT',
  embedding: { provider: 'google', apiKey: 'google-test', model: 'gemini-embedding-001' },
  github: { token: 'ghp-test', owner: 'owner', name: 'repo', ref: 'main' },
  knownSecretValues: [],
  port: 0,
  mode: 'demo',
};

/** The Accord application as the channel sees it; enrollment is "durable" across channel instances. */
class FakeApplication implements ApplicationPort {
  accepted: InboundEvent[] = [];
  enrolled = new Set<string>();
  onAccept: (() => void) | null = null;

  async acceptEvent(event: InboundEvent): Promise<IngestReceipt> {
    this.onAccept?.();
    if (!event.wasMention && !this.enrolled.has(event.thread.rootTs)) {
      return { accepted: false, duplicate: false, contextRevision: null, reason: 'thread not enrolled' };
    }
    this.enrolled.add(event.thread.rootTs);
    this.accepted.push(event);
    return { accepted: true, duplicate: false, contextRevision: this.accepted.length, reason: null };
  }

  async acceptAction(_action: OwnerAction): Promise<ActionReceipt> {
    return { status: 'not_found', view: null };
  }

  async getThreadView(thread: ThreadRef): Promise<ThreadView> {
    return { thread, enrolled: this.enrolled.has(thread.rootTs), contextRevision: this.accepted.length, decision: null, finding: null, publicationPending: false };
  }

  async recordPublicationReceipt(_receipt: PublicationReceipt): Promise<void> {}
}

/** FakeAdapter that also records the streamed answer text, so a test can see what reached Slack. */
class RecordingAdapter extends FakeAdapter {
  answers: string[] = [];

  override createRunRenderer(target: unknown): RunRenderer {
    const renderer = super.createRunRenderer(target);
    let text = '';
    const answers = this.answers;
    return {
      ...renderer,
      subscriber: {
        ...renderer.subscriber,
        onTextMessageContentEvent: ({ event }) => {
          text += event.delta;
        },
      },
      async finish() {
        if (text) answers.push(text);
        await renderer.finish?.();
      },
    };
  }
}

function turn(input: { ts: string; text: string; mentioned: boolean; author?: string }) {
  return {
    conversationKey: `${CHANNEL}::${ROOT}`,
    replyTarget: { channel: CHANNEL, threadTs: ROOT },
    userText: input.text,
    platform: 'fake',
    actor: { id: input.author ?? OWNER, kind: 'human' as const },
    eventId: `evt-${input.ts}`,
    operation: { kind: 'created' as const, logicalMessageId: input.ts, revisionId: input.ts, mentioned: input.mentioned },
  };
}

function findingModel(): ScriptedModel {
  return scriptedToolModel({ toolName: 'get_current_finding', toolArgs: { threadTs: ROOT }, answer: 'Accord is following this thread.' });
}

async function startChannel(app: FakeApplication, transport: Parameters<typeof createSlackChannel>[3]) {
  const adapter = new RecordingAdapter();
  const slackChannel = createSlackChannel(app, config, undefined, { ...transport, adapters: [adapter] });
  await slackChannel.channel.ɵruntime.start();
  return {
    adapter,
    send: (input: Parameters<typeof turn>[0]) => adapter.getSink().onTurn(turn(input)),
    stop: async () => {
      await slackChannel.channel.ɵruntime.stop();
      await slackChannel.close();
    },
  };
}

describe('direct Slack transport (end to end, offline)', () => {
  it('answers a mention that needs a tool call: accept, subscribe, tool, final answer', async () => {
    const app = new FakeApplication();
    const scripted = findingModel();
    const bridge = await startChannel(app, directSlackTransport(app, config, builtInAgentFor(scripted.model)));
    try {
      await bridge.send({ ts: '1757635200.000100', text: 'what is the status of this thread?', mentioned: true });

      assert.equal(app.accepted.length, 1);
      assert.equal(app.accepted[0].wasMention, true);
      assert.equal(app.accepted[0].thread.rootTs, ROOT);
      assert.equal(scripted.prompts.length, 2, 'tool call, then continuation');
      assert.match(JSON.stringify(scripted.prompts[1]), /Accord is actively following this thread/);
      assert.deepEqual(bridge.adapter.answers, ['Accord is following this thread.']);
    } finally {
      await bridge.stop();
    }
  });

  it('control: without the agent facade the same turn fails after the tool call', async () => {
    const app = new FakeApplication();
    const scripted = findingModel();
    const { store } = directSlackTransport(app, config);
    const bridge = await startChannel(app, { agent: builtInAgentFor(scripted.model), store });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      try {
        await bridge.send({ ts: '1757635200.000100', text: 'what is the status of this thread?', mentioned: true });
      } catch (error) {
        errors.push(error);
      }
    } finally {
      console.error = original;
      await bridge.stop();
    }
    assert.deepEqual(bridge.adapter.answers, [], 'no answer reached Slack');
    assert.ok(errors.some((error) => /Agent is already running/.test(inspect(error, { depth: 5 }))), 'the run failed on the re-entry guard');
  });

  it('keeps following an enrolled thread after a restart', async () => {
    const app = new FakeApplication();
    const first = await startChannel(app, directSlackTransport(app, config, builtInAgentFor(findingModel().model)));
    await first.send({ ts: '1757635200.000100', text: 'what is the status of this thread?', mentioned: true });
    await first.stop();

    // A new process: fresh in-memory Channels state, same durable Accord enrollment.
    const scripted = findingModel();
    const restarted = await startChannel(app, directSlackTransport(app, config, builtInAgentFor(scripted.model)));
    try {
      await restarted.send({ ts: '1757635300.000200', text: 'and where is that enforced?', mentioned: false });

      assert.equal(app.accepted.length, 2);
      assert.equal(app.accepted[1].wasMention, false);
      assert.equal(app.accepted[1].message.ts, '1757635300.000200');
      assert.deepEqual(restarted.adapter.answers, ['Accord is following this thread.']);
    } finally {
      await restarted.stop();
    }
  });

  it('control: with in-memory subscriptions only, the same follow-up is dropped after a restart', async () => {
    const app = new FakeApplication();
    app.enrolled.add(ROOT);
    const scripted = findingModel();
    const { agent } = directSlackTransport(app, config, builtInAgentFor(scripted.model));
    const bridge = await startChannel(app, { agent });
    try {
      await bridge.send({ ts: '1757635300.000200', text: 'and where is that enforced?', mentioned: false });
      assert.equal(app.accepted.length, 0);
      assert.equal(scripted.prompts.length, 0);
    } finally {
      await bridge.stop();
    }
  });

  it('runs turns in one thread one after another', async () => {
    const app = new FakeApplication();
    const scripted = findingModel();
    const openAtAccept: number[] = [];
    app.onAccept = () => openAtAccept.push(scripted.openStreams());
    const bridge = await startChannel(app, directSlackTransport(app, config, builtInAgentFor(scripted.model)));
    try {
      await Promise.all([
        bridge.send({ ts: '1757635200.000100', text: 'what is the status of this thread?', mentioned: true }),
        bridge.send({ ts: '1757635200.000300', text: 'what changed since then?', mentioned: true }),
      ]);
      assert.equal(app.accepted.length, 2);
      assert.deepEqual(openAtAccept, [0, 0], 'the second turn started only after the first finished');
      assert.equal(bridge.adapter.answers.length, 2);
    } finally {
      await bridge.stop();
    }
  });

  it('ignores an unenrolled thread reply without calling the model', async () => {
    const app = new FakeApplication();
    const scripted = findingModel();
    const bridge = await startChannel(app, directSlackTransport(app, config, builtInAgentFor(scripted.model)));
    try {
      await bridge.send({ ts: '1757635300.000200', text: 'lunch at noon?', mentioned: false });
      assert.equal(app.accepted.length, 0);
      assert.equal(scripted.prompts.length, 0);
      assert.deepEqual(bridge.adapter.answers, []);
    } finally {
      await bridge.stop();
    }
  });
});
