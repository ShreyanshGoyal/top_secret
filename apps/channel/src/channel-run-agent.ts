/** @accord/channel — fresh-inner-agent facade for the direct Slack transport.
 * Restored from the starter's ChannelRunAgent (bootstrap commit 4b672f1).
 *
 * The direct Channels run loop re-enters the same agent instance as soon as a tool result is
 * appended. BuiltInAgent clears its private abort controller later, during async cleanup, so an
 * immediate second `runAgent()` on the same instance throws "Agent is already running". Accord's
 * prompt makes almost every turn call a tool, so without this facade nearly every direct-mode
 * answer would fail. The managed (Intelligence) path wraps the agent itself and does not use this.
 *
 * The outer agent keeps the AG-UI transcript, state and subscribers; each low-level `run(input)`
 * is delegated to a brand-new inner agent from the factory.
 */
import { AbstractAgent, type BaseEvent, type RunAgentInput } from '@ag-ui/client';
import { Observable, type Subscription } from 'rxjs';

export type InnerAgentFactory = (threadId: string) => AbstractAgent;

export class ChannelRunAgent extends AbstractAgent {
  private activeInner: AbstractAgent | undefined;

  constructor(
    private agentFactory: InnerAgentFactory,
    threadId?: string,
  ) {
    super({ threadId });
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let inner: AbstractAgent | undefined;
      let subscription: Subscription | undefined;

      const release = () => {
        if (this.activeInner === inner) this.activeInner = undefined;
      };

      try {
        inner = this.agentFactory(input.threadId);
        inner.threadId = input.threadId;
        this.activeInner = inner;
        subscription = inner.run(input).subscribe({
          next: (event) => subscriber.next(event),
          error: (error) => {
            release();
            subscriber.error(error);
          },
          complete: () => {
            release();
            subscriber.complete();
          },
        });
      } catch (error) {
        release();
        subscriber.error(error);
      }

      return () => {
        subscription?.unsubscribe();
        inner?.abortRun();
        release();
      };
    });
  }

  override abortRun() {
    this.activeInner?.abortRun();
    super.abortRun();
  }

  override clone(): ChannelRunAgent {
    const cloned = super.clone() as ChannelRunAgent;
    cloned.agentFactory = this.agentFactory;
    cloned.activeInner = undefined;
    return cloned;
  }
}
