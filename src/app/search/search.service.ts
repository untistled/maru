import { Injectable, inject, signal } from '@angular/core';
import type { NodeSummary, SearchHit } from '../services/vault.service';
import { VaultService } from '../services/vault.service';
import { WorkbenchStore } from '../workbench/workbench.store';

function summaryHit(node: NodeSummary): SearchHit {
  return {
    nodeId: node.id,
    title: node.title,
    blockId: null,
    snippet: '',
    titleMatch: true,
  };
}

/** App-level search. Flow and Atlas share the same overlay and shortcut. */
@Injectable({ providedIn: 'root' })
export class SearchService {
  private readonly vault = inject(VaultService);
  private readonly store = inject(WorkbenchStore);

  readonly open = signal(false);
  readonly query = signal('');
  readonly results = signal<SearchHit[]>([]);
  readonly searching = signal(false);

  private timer: number | null = null;
  private seq = 0;

  toggle(): void {
    if (this.open()) {
      this.close();
    } else {
      this.openSearch();
    }
  }

  openSearch(): void {
    this.open.set(true);
    void this.run(this.query());
  }

  close(): void {
    this.open.set(false);
    this.searching.set(false);

    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  onQuery(value: string): void {
    this.query.set(value);

    if (this.timer !== null) {
      window.clearTimeout(this.timer);
    }

    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.run(value);
    }, 120);
  }

  choose(hit: SearchHit): void {
    this.close();
    this.store.revealBlockId.set(hit.blockId);
    this.store.focus(hit.nodeId, 'replace');
    this.store.setMode('flow');
    this.store.docOpen.set(hit.blockId !== null);
  }

  chooseFirst(): void {
    const first = this.results()[0];

    if (first) {
      this.choose(first);
    }
  }

  kind(id: string): string {
    return this.vault.nodes().find((node) => node.id === id)?.kind ?? 'thought';
  }

  private async run(query: string): Promise<void> {
    const trimmed = query.trim();
    const seq = ++this.seq;

    if (!trimmed) {
      this.searching.set(false);
      this.results.set(this.vault.nodes().slice(0, 8).map(summaryHit));
      return;
    }

    if (!this.vault.isTauri) {
      const lower = trimmed.toLowerCase();
      this.searching.set(false);
      this.results.set(
        this.vault
          .nodes()
          .filter((node) => node.title.toLowerCase().includes(lower))
          .slice(0, 10)
          .map(summaryHit),
      );
      return;
    }

    this.searching.set(true);
    const hits = await this.vault.search(trimmed, 12);

    if (seq !== this.seq) {
      return;
    }

    this.searching.set(false);
    this.results.set(hits);
  }
}
