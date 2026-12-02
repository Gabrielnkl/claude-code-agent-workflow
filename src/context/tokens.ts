import type { Message } from "../types";

const CHARS_PER_TOKEN = 4;

export function messageTokens(message: Message): number {
  let chars = 0;
  for (const block of message.content) {
    if (block.type === "text") chars += block.text.length;
    else if (block.type === "tool_use") chars += block.name.length + JSON.stringify(block.input).length;
    else chars += block.content.length + block.name.length;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function totalTokens(messages: Message[]): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0);
}
