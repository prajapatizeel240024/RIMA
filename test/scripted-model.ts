import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";

// A chat model that plays a script: each turn is either a set of tool calls or a final text. The agent loop,
// the tools and the recording all run for real; only the model's decisions are fixed. That makes the tests
// deterministic and free of API keys. The golden-set eval (npm run eval:assistant) is where the real model
// is judged.
export type ScriptedTurn = { text: string } | { tools: Array<{ name: string; args: Record<string, unknown> }> };

export class ScriptedChatModel extends BaseChatModel {
  private readonly turns: ScriptedTurn[];
  // Everything the model was shown, one entry per turn, so a test can check what the tools returned.
  readonly seen: BaseMessage[][] = [];

  constructor(turns: ScriptedTurn[]) {
    super({});
    this.turns = [...turns];
  }

  _llmType(): string {
    return "scripted";
  }

  bindTools() {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push(messages);
    const turn = this.turns.shift();
    if (!turn) throw new Error("The script ran out of turns.");
    const usage_metadata = { input_tokens: 100, output_tokens: 20, total_tokens: 120 };
    const message =
      "text" in turn
        ? new AIMessage({ content: turn.text, usage_metadata })
        : new AIMessage({
            content: "",
            usage_metadata,
            tool_calls: turn.tools.map((call, index) => ({
              id: `call_${this.seen.length}_${index}`,
              name: call.name,
              args: call.args,
              type: "tool_call" as const,
            })),
          });
    return { generations: [{ text: "text" in turn ? turn.text : "", message }] };
  }
}
