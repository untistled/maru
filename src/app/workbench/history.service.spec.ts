import { TestBed } from '@angular/core/testing';
import { VaultService, type ApplyResult } from '../services/vault.service';
import { HistoryService } from './history.service';

const OK: ApplyResult = {
  txId: 'tx',
  nodes: [],
  removed: [],
  graph: { version: 1, nodes: {}, edges: [], views: [], threads: [] },
};

describe('HistoryService', () => {
  let apply: ReturnType<typeof vi.fn>;
  let history: HistoryService;

  beforeEach(() => {
    apply = vi.fn(async () => OK);
    TestBed.configureTestingModule({
      providers: [{ provide: VaultService, useValue: { apply } }],
    });
    history = TestBed.inject(HistoryService);
  });

  it('undoes and redoes recorded ops', async () => {
    history.record('创建', [{ op: 'deleteNode', id: 'a' }], [{ op: 'restoreNode', id: 'a' }]);

    expect(history.canUndo()).toBe(true);
    expect(history.undoLabel()).toBe('创建');

    expect(await history.undo()).toBe(true);
    expect(apply).toHaveBeenLastCalledWith([{ op: 'deleteNode', id: 'a' }], 'undo:创建');
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);

    expect(await history.redo()).toBe(true);
    expect(apply).toHaveBeenLastCalledWith([{ op: 'restoreNode', id: 'a' }], 'redo:创建');
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
  });

  it('keeps the entry when the write fails', async () => {
    apply.mockResolvedValueOnce(null);
    history.record('创建', [{ op: 'deleteNode', id: 'a' }], [{ op: 'restoreNode', id: 'a' }]);

    expect(await history.undo()).toBe(false);
    expect(history.canUndo()).toBe(true);
  });

  it('drops redo entries when a new command is recorded', async () => {
    history.record('a', [{ op: 'deleteNode', id: 'a' }], [{ op: 'restoreNode', id: 'a' }]);
    await history.undo();
    expect(history.canRedo()).toBe(true);

    history.record('b', [], []);
    expect(history.canRedo()).toBe(false);
  });

  it('clears both stacks', () => {
    history.record('a', [], []);
    history.clear();
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });
});
