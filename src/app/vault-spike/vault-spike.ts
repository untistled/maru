import { Component, OnInit, ViewChild, ViewEncapsulation, inject, signal } from '@angular/core';
import { serializeNode } from '../core/serialization';
import type { MaruNode } from '../core/types';
import { DocumentEditor } from '../editor/document-editor';
import { VaultService } from '../services/vault.service';

@Component({
  selector: 'app-vault-spike',
  imports: [DocumentEditor],
  templateUrl: './vault-spike.html',
  styleUrl: './vault-spike.scss',
  encapsulation: ViewEncapsulation.None,
})
export class VaultSpike implements OnInit {
  readonly vault = inject(VaultService);

  readonly selectedId = signal<string | null>(null);
  readonly selectedNode = signal<MaruNode | null>(null);
  readonly selectedJson = signal('');
  readonly mode = signal<'editor' | 'json'>('editor');

  @ViewChild(DocumentEditor)
  private documentEditor?: DocumentEditor;

  ngOnInit(): void {
    if (this.vault.isTauri) {
      void this.vault.refresh().then(() => this.selectFirst());
    }
  }

  async openVault(): Promise<void> {
    await this.vault.openVault();
    await this.selectFirst();
  }

  async createVault(): Promise<void> {
    await this.vault.createVault();
    await this.selectFirst();
  }

  async newThought(): Promise<void> {
    const node = await this.vault.createThought('未命名想法');
    if (node) {
      this.setSelected(node);
    }
  }

  async selectNode(id: string): Promise<void> {
    const node = await this.vault.readNode(id);
    if (node) {
      this.setSelected(node);
    }
  }

  async reloadSelected(): Promise<void> {
    const id = this.selectedId();
    if (id) {
      await this.selectNode(id);
    }
  }

  async setMode(mode: 'editor' | 'json'): Promise<void> {
    if (mode === 'json') {
      await this.documentEditor?.flush();
      await this.reloadSelected();
    }

    this.mode.set(mode);
  }

  async closeVault(): Promise<void> {
    await this.vault.closeVault();
    this.clearSelected();
  }

  copyJson(): void {
    const text = this.selectedJson();
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => undefined);
    }
  }

  formatTime(iso: string): string {
    if (!iso) {
      return '—';
    }

    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-CN');
  }

  private async selectFirst(): Promise<void> {
    const nodes = this.vault.nodes();
    if (nodes.length) {
      await this.selectNode(nodes[0].id);
    } else {
      this.clearSelected();
    }
  }

  private setSelected(node: MaruNode): void {
    this.selectedId.set(node.id);
    this.selectedNode.set(node);
    this.selectedJson.set(serializeNode(node));
  }

  private clearSelected(): void {
    this.selectedId.set(null);
    this.selectedNode.set(null);
    this.selectedJson.set('');
  }
}
