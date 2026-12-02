import { CONTINUE, type LoopEvent, type TerminalResult } from "./types";
import type { Session } from "./session";
import { runTurn } from "./turn";

/**
 * The outer driver.
 *
 * Claude Code's version is:
 *   while (!0) { let E = yield* ly(); if (E !== mo) return E }
 * i.e. run a turn, and unless the turn returned the "continue" sentinel, stop.
 */
export async function* runAgent(session: Session): AsyncGenerator<LoopEvent, TerminalResult> {
  while (true) {
    const result = yield* runTurn(session);
    if (result !== CONTINUE) return result;
  }
}
