/** @accord/channel — direct Slack transport wiring.
 * Runs the Accord Channel on its own Bolt Socket Mode connection, with no dependency on
 * CopilotKit Intelligence. Selected with ACCORD_SLACK_TRANSPORT=direct.
 *
 * Three things differ from the managed transport, each restoring a guarantee the managed
 * transport provided for free:
 * - agent: a fresh inner agent per run, because the direct run loop re-enters the agent after
 *   every tool result (see `channel-run-agent.ts`);
 * - store: subscriptions survive a restart through Accord's durable enrollment
 *   (see `subscription-store.ts`);
 * - concurrency: turns in one Slack thread run one after another, as managed delivery
 *   serialized them, so two messages never race through acceptance and the agent.
 */
import type { ApplicationPort } from '@accord/contracts';
import { makeChannelAgent } from './agent.js';
import type { SlackChannelTransport } from './channel.js';
import { ChannelRunAgent } from './channel-run-agent.js';
import type { ChannelAppConfig } from './config.js';
import { createEnrollmentBackedStore } from './subscription-store.js';

export function directSlackTransport(
  app: Pick<ApplicationPort, 'getThreadView'>,
  config: Pick<ChannelAppConfig, 'teamId' | 'channelId'>,
  innerAgent: (threadId: string) => ReturnType<typeof makeChannelAgent> = makeChannelAgent,
): Required<Pick<SlackChannelTransport, 'agent' | 'store'>> {
  return {
    agent: (threadId: string) => new ChannelRunAgent(innerAgent, threadId),
    store: {
      adapter: createEnrollmentBackedStore({ app, teamId: config.teamId, channelId: config.channelId }),
      concurrency: 'serial',
    },
  };
}
