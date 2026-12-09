import { Injectable, inject, signal } from '@angular/core';
import { createNode } from '../core/block-tree';
import { createEdge } from '../core/graph';
import { toNodeFile } from '../core/serialization';
import type { NodeSummary } from '../services/vault.service';
import { VaultService } from '../services/vault.service';
import { HistoryService } from '../workbench/history.service';
import { WorkbenchStore } from '../workbench/workbench.store';

interface NodeTarget {
  node: NodeSummary;
  x: number;
  y: number;
}

@Injectable({ providedIn: 'root' })
export class NodeMenuService {
  private readonly vault = inject(VaultService);
  private readonly store = inject(WorkbenchStore);
  private readonly commands = inject(HistoryService);

  readonly hover = signal<NodeTarget | null>(null);
  readonly menu = signal<NodeTarget | null>(null);
  private hideTimer: number | null = null;

  hoverNode(node: NodeSummary, event: PointerEvent): void {
    if (this.menu()) {
      return;
    }

    this.cancelHide();
    const target = event.currentTarget as HTMLElement | null;
    const rect = target?.getBoundingClientRect();

    if (!rect) {
      return;
    }

    this.hover.set({
      node,
      x: Math.max(8, Math.min(rect.right - 30, window.innerWidth - 34)),
      y: Math.max(8, Math.min(rect.top + 8, window.innerHeight - 34)),
    });
  }

  leave(): void {
    this.cancelHide();

    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;

      if (!this.menu()) {
        this.hover.set(null);
      }
    }, 140);
  }

  keepHover(): void {
    this.cancelHide();
  }

  open(node: NodeSummary, event: MouseEvent | PointerEvent): void {
    event.preventDefault();
    this.openAt(node, event.clientX, event.clientY);
  }

  openAt(node: NodeSummary, x: number, y: number): void {
    this.cancelHide();
    this.hover.set(null);
    this.menu.set({
      node,
      x: Math.max(8, Math.min(x, window.innerWidth - 220)),
      y: Math.max(8, Math.min(y, window.innerHeight - 280)),
    });
  }

  openById(id: string, x: number, y: number): void {
    const node = this.vault.nodes().find((candidate) => candidate.id === id);

    if (node) {
      this.openAt(node, x, y);
    }
  }

  openFromHover(): void {
    const target = this.hover();

    if (!target) {
      return;
    }

    this.hover.set(null);
    this.menu.set({
      node: target.node,
      x: Math.max(8, Math.min(target.x, window.innerWidth - 220)),
      y: Math.max(8, Math.min(target.y, window.innerHeight - 280)),
    });
  }

  close(): void {
    this.menu.set(null);
    this.hover.set(null);
    this.cancelHide();
  }

  openDocument(node: NodeSummary): void {
    this.store.revealBlockId.set(null);
    this.store.focus(node.id, 'replace');
    this.store.setMode('flow');
    this.store.docOpen.set(true);
    this.close();
  }

  locateInFlow(node: NodeSummary): void {
    this.store.focus(node.id, 'replace');
    this.store.setMode('flow');
    this.close();
  }

  async createChild(node: NodeSummary): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    const child = createNode({ title: '未命名想法' });
    const edge = createEdge({ from: node.id, to: child.id, type: 'expands' });
    const result = await this.vault.apply(
      [
        { op: 'writeNode', node: toNodeFile(child) },
        { op: 'addEdge', edge },
      ],
      'node.create',
    );

    if (result) {
      this.commands.record(
        '新想法',
        [
          { op: 'deleteNode', id: child.id },
          { op: 'removeEdge', id: edge.id },
        ],
        [
          { op: 'restoreNode', id: child.id },
          { op: 'addEdge', edge },
        ],
      );
      this.store.focus(child.id, 'push');
      this.store.setMode('flow');
    }

    this.close();
  }

  async togglePark(node: NodeSummary): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    const next = node.status === 'parked' ? 'active' : 'parked';
    const result = await this.vault.apply(
      [{ op: 'setNodeStatus', id: node.id, status: next }],
      'node.status',
    );

    if (result) {
      this.commands.record(
        next === 'parked' ? '停泊' : '恢复停泊',
        [{ op: 'setNodeStatus', id: node.id, status: node.status }],
        [{ op: 'setNodeStatus', id: node.id, status: next }],
      );
    }

    this.close();
  }

  async deleteNode(node: NodeSummary): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    const result = await this.vault.apply([{ op: 'deleteNode', id: node.id }], 'node.delete');

    if (result) {
      this.commands.record(
        '删除',
        [{ op: 'restoreNode', id: node.id }],
        [{ op: 'deleteNode', id: node.id }],
      );
      this.store.ensureFocus();
    }

    this.close();
  }

  async copyReference(node: NodeSummary): Promise<void> {
    try {
      await navigator.clipboard.writeText(`((${node.id}))`);
    } catch {
      // Clipboard may be unavailable; the menu still closes.
    }

    this.close();
  }

  private cancelHide(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
}
