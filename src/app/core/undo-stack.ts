export interface UndoEntry<T> {
  state: T;
  label?: string;
}

/**
 * Snapshot-based undo/redo. Correct and simple for M1; the command layer can
 * replace it later if snapshots become too expensive.
 */
export class UndoStack<T> {
  private past: UndoEntry<T>[] = [];
  private future: UndoEntry<T>[] = [];

  constructor(
    private current: T,
    private readonly limit = 100,
  ) {}

  get value(): T {
    return this.current;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  get undoLabel(): string | undefined {
    return this.past.at(-1)?.label;
  }

  get redoLabel(): string | undefined {
    return this.future.at(-1)?.label;
  }

  commit(next: T, label?: string): void {
    if (Object.is(next, this.current)) {
      return;
    }

    this.past.push({ state: this.current, label });
    if (this.past.length > this.limit) {
      this.past.splice(0, this.past.length - this.limit);
    }

    this.current = next;
    this.future = [];
  }

  undo(): T | undefined {
    const entry = this.past.pop();
    if (!entry) {
      return undefined;
    }

    this.future.push({ state: this.current, label: entry.label });
    this.current = entry.state;
    return this.current;
  }

  redo(): T | undefined {
    const entry = this.future.pop();
    if (!entry) {
      return undefined;
    }

    this.past.push({ state: this.current, label: entry.label });
    this.current = entry.state;
    return this.current;
  }

  reset(value: T): void {
    this.current = value;
    this.past = [];
    this.future = [];
  }
}
