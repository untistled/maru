import { newUlid, nowIso } from './ids';

export interface JournalEntry<T = unknown> {
  id: string;
  type: string;
  at: string;
  payload: T;
}

export class Journal {
  private entries: JournalEntry[] = [];

  constructor(private readonly limit = 2000) {}

  append<T>(type: string, payload: T, at: string = nowIso()): JournalEntry<T> {
    const entry: JournalEntry<T> = {
      id: newUlid(),
      type,
      at,
      payload,
    };

    this.entries.push(entry as JournalEntry);
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit);
    }

    return entry;
  }

  get all(): readonly JournalEntry[] {
    return this.entries;
  }

  get size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries = [];
  }

  toJSONL(): string {
    return this.entries.map((entry) => JSON.stringify(entry)).join('\n');
  }

  static fromJSONL(text: string, limit = 2000): Journal {
    const journal = new Journal(limit);

    for (const line of text.split('\n')) {
      if (!line.trim()) {
        continue;
      }

      const parsed = JSON.parse(line) as Partial<JournalEntry>;

      if (
        typeof parsed.id !== 'string' ||
        typeof parsed.type !== 'string' ||
        typeof parsed.at !== 'string'
      ) {
        throw new Error('Invalid journal entry');
      }

      journal.entries.push({
        id: parsed.id,
        type: parsed.type,
        at: parsed.at,
        payload: parsed.payload,
      });
    }

    return journal;
  }
}
