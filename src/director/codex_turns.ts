/** Which model ran each turn of a Codex rollout. */

/** One turn, or in an older rollout without turns, everything since the last model was named. */
export interface CodexTurn {
  id?: string;
  /** The models named for this turn, wherever the rollout names them. */
  models: Set<unknown>;
  /** Whether one of them was named while the turn was open. */
  named: boolean;
  /** False once anything about the turn is missing, repeated or contradicted. */
  clear: boolean;
}

/**
 * Follows a rollout one entry at a time. Ask for a turn's model only after the last entry, because
 * a contradiction can come later.
 */
export class CodexTurns {
  #turns = new Map<string, CodexTurn>();
  /** Each start that has not ended. A turn that starts twice is here twice. */
  #open: CodexTurn[] = [];
  #started = new Set<CodexTurn>();
  #unmarked: CodexTurn | undefined;
  /** Whether a start or an end has been seen yet. */
  #marked = false;
  /** Whether this is an older rollout, which marks no turns and leaves out every turn ID. */
  legacy = true;

  /** The turn in progress. When several are open, none of them is clear. */
  get open(): CodexTurn | undefined {
    return this.#open.at(-1) ?? this.#unmarked;
  }

  observe(entry: Record<string, unknown>): void {
    const payload = entry.payload as Record<string, unknown> | undefined;
    const type = entry.type === "event_msg" ? payload?.type : entry.type;
    const starts = type === "task_started",
      ends = type === "task_complete" ||
        type === "turn_aborted";
    if (!starts && !ends && type !== "turn_context") return;
    const id = payload?.turn_id;
    if (starts || ends || id !== undefined) this.legacy = false;
    const turn = typeof id === "string" && id.trim() ? this.#turn(id) : undefined;
    if (starts) this.#start(turn ?? { models: new Set(), named: false, clear: false });
    else if (ends) {
      const at = turn ? this.#open.lastIndexOf(turn) : -1;
      if (at >= 0) this.#open.splice(at, 1);
      else {
        if (turn) turn.clear = false;
        this.#doubt();
      }
    } else {
      // Codex can leave out the marker for a session's first turn, but still names that turn.
      if (turn && !this.#marked && !this.#started.has(turn)) this.#start(turn);
      if (this.legacy) {
        this.#unmarked = { models: new Set(), named: true, clear: true };
      }
      (turn ?? this.#unmarked)?.models.add(payload?.model);
      if (turn && this.#open.includes(turn)) turn.named = true;
      if (!turn || this.#open.some((other) => other !== turn)) this.#doubt();
    }
    if (starts || ends) this.#marked = true;
  }

  /** The one model that ran this turn, or undefined when the rollout does not show that. */
  modelOf(turn: CodexTurn | undefined): unknown {
    if (!turn?.clear || !turn.named || turn.models.size !== 1) return undefined;
    return turn.id === undefined && !this.legacy ? undefined : [...turn.models][0];
  }

  /** The turn that an entry names, when the rollout marks that turn. */
  named(id: unknown): CodexTurn | undefined {
    return typeof id === "string" ? this.#turns.get(id) : undefined;
  }

  #turn(id: string): CodexTurn {
    const turn = this.#turns.get(id) ?? { id, models: new Set(), named: false, clear: true };
    this.#turns.set(id, turn);
    return turn;
  }

  #start(turn: CodexTurn): void {
    if (this.#started.has(turn)) turn.clear = false;
    this.#started.add(turn);
    this.#open.push(turn);
    if (this.#open.length > 1) this.#doubt();
  }

  /** Something happened that no open turn accounts for, so none of them can be trusted. */
  #doubt(): void {
    for (const turn of this.#open) turn.clear = false;
  }
}
