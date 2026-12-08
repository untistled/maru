import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { appendBlock, createNode } from '../core/block-tree';
import type { NodeStatus } from '../core/types';
import { VaultService } from '../services/vault.service';
import { HistoryService } from '../workbench/history.service';
import { DocumentEditor } from './document-editor';

const AT = '2026-01-01T00:00:00.000Z';

function summary(id: string, title: string) {
  return {
    id,
    title,
    kind: 'thought' as const,
    status: 'active' as NodeStatus,
    updatedAt: AT,
    lastTouchedAt: AT,
    file: `${id}.json`,
  };
}

describe('DocumentEditor', () => {
  it('loads a node into a bound Y.Doc and saves the seed', async () => {
    let node = createNode({ title: 'T', id: 'n1', at: AT });
    node = appendBlock(node, 'n1', '一', AT, 'b1');

    const writeYjs = vi.fn(async () => true);
    const writeNode = vi.fn(async () => summary('n1', 'T'));
    const vault = {
      isTauri: true,
      readNode: vi.fn(async () => node),
      readYjs: vi.fn(async () => null),
      writeYjs,
      writeNode,
      backlinks: vi.fn(async () => []),
      apply: vi.fn(async () => null),
      remoteDocUpdate: signal(null),
      metaChanged: signal(0),
      publishYjsUpdate: vi.fn(async () => undefined),
      publishYjsSnapshot: vi.fn(async () => undefined),
    };

    TestBed.configureTestingModule({
      providers: [
        { provide: VaultService, useValue: vault },
        { provide: HistoryService, useValue: { record: vi.fn() } },
      ],
    });

    const fixture = TestBed.createComponent(DocumentEditor);
    fixture.componentInstance.nodeId = 'n1';
    fixture.detectChanges();

    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('一');
    expect(writeYjs).toHaveBeenCalledWith('n1', expect.any(Uint8Array));
    expect(writeNode).toHaveBeenCalled();

    fixture.destroy();
  });
});
