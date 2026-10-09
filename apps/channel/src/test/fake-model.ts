/** Test double: a scripted language model for BuiltInAgent, so agent runs need no provider. */
import { BuiltInAgent, type BuiltInAgentClassicConfig } from '@copilotkit/runtime/v2';

type BuiltInModel = BuiltInAgentClassicConfig['model'];
type PromptMessage = { role: string; content: unknown };
type StreamOptions = { prompt?: PromptMessage[] };

const USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

export interface ScriptedModel {
  model: BuiltInModel;
  /** Every prompt the agent sent, in order. */
  prompts: PromptMessage[][];
  /** Streams currently open; a second agent run starting while this is non-zero overlapped. */
  openStreams: () => number;
}

/**
 * Calls `toolName` with `toolArgs` until the prompt carries a tool result, then answers `answer`.
 * Each stream stays open for `streamMs`, like a real provider, which is what exposes the
 * BuiltInAgent re-entry guard when a run loop continues immediately after a tool result.
 */
export function scriptedToolModel(options: { toolName: string; toolArgs: Record<string, unknown>; answer: string; streamMs?: number }): ScriptedModel {
  const prompts: PromptMessage[][] = [];
  let open = 0;
  const model = {
    specificationVersion: 'v3',
    provider: 'fake',
    modelId: 'fake-model',
    supportedUrls: {},
    doGenerate: async () => ({ content: [], finishReason: 'stop', usage: USAGE, warnings: [] }),
    doStream: async ({ prompt = [] }: StreamOptions) => {
      prompts.push(prompt);
      const answered = prompt.some((message) => message.role === 'tool');
      return {
        stream: new ReadableStream({
          start(controller) {
            open += 1;
            setTimeout(() => {
              open -= 1;
              controller.close();
            }, options.streamMs ?? 25);
            controller.enqueue({ type: 'stream-start', warnings: [] });
            if (!answered) {
              controller.enqueue({ type: 'tool-call', toolCallId: `call_${prompts.length}`, toolName: options.toolName, input: JSON.stringify(options.toolArgs) });
              controller.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage: USAGE });
              return;
            }
            controller.enqueue({ type: 'text-start', id: 'answer' });
            controller.enqueue({ type: 'text-delta', id: 'answer', delta: options.answer });
            controller.enqueue({ type: 'text-end', id: 'answer' });
            controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: USAGE });
          },
        }),
      };
    },
  } as unknown as BuiltInModel;
  return { model, prompts, openStreams: () => open };
}

export function builtInAgentFor(model: BuiltInModel) {
  return (threadId: string) => {
    const agent = new BuiltInAgent({ model, prompt: 'Test prompt', maxSteps: 16, temperature: 0 });
    agent.threadId = threadId;
    return agent;
  };
}
