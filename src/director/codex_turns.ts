/** Which model ran each turn of a Codex rollout. */

export interface CodexTurn {
  id?: unknown;
  /** The models named while this turn was open. */
  models: Set<unknown>;
  /** The models named for this turn before it started or after it ended. */
  elsewhere: Set<unknown>;
  /** False when the turn has no ID, started twice or overlapped another. */
  clear: boolean;
}

/**
 * Follows a rollout one entry at a time. Judge a turn only after the last entry, because a
 * contradiction can come later. Older rollouts mark no turns, so there the newest model counts.
 */
export class CodexTurns {
  #turns = new Map<unknown, CodexTurn>();
  #elsewhere = new Map<unknown, Set<unknown>>();
  marked = false;
  open: CodexTurn | undefined;

  observe(entry: Record<string, unknown>): void {
    const payload = entry.payload as Record<string, unknown> | undefined;
    const id = payload?.turn_id, type = entry.type === "event_msg" ? payload?.type : entry.type;
    if (type === "task_started") {
      this.marked = true;
      const known = this.#turns.get(id), previous = this.open;
      this.open = known ?? {
        id,
        models: new Set(),
        elsewhere: this.#outside(id),
        clear: typeof id === "string" && id.trim() !== "",
      };
      this.#turns.set(id, this.open);
      if (known) known.clear = false;
      if (previous) previous.clear = this.open.clear = false;
    } else if (type === "task_complete" || type === "turn_aborted") {
      this.marked = true;
      if (this.open && this.open.id !== id) this.open.clear = false;
      else this.open = undefined;
    } else if (type === "turn_context") {
      if (!this.marked) {
        this.open = {
          models: new Set([payload?.model]),
          elsewhere: new Set(),
          clear: id === undefined,
        };
      } else if (this.open && (id === undefined || id === this.open.id)) {
        this.open.models.add(payload?.model);
      } else this.#outside(id).add(payload?.model);
    }
  }

  #outside(id: unknown): Set<unknown> {
    const found = this.#elsewhere.get(id) ?? new Set();
    this.#elsewhere.set(id, found);
    return found;
  }
}

/** Whether a turn's record names two different models. */
export const turnConflicts = ({ models, elsewhere }: CodexTurn): boolean =>
  models.union(elsewhere).size > 1;

/** The one model that ran a turn, or undefined when its record does not show that. */
export const turnModel = (turn: CodexTurn | undefined): unknown =>
  turn?.clear && turn.models.size === 1 && !turnConflicts(turn) ? [...turn.models][0] : undefined;
