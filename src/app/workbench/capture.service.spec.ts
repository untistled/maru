import { TestBed } from '@angular/core/testing';
import { VaultService, type ApplyResult } from '../services/vault.service';
import { CaptureService } from './capture.service';
import { HistoryService } from './history.service';
import { WorkbenchStore } from './workbench.store';

const OK: ApplyResult = {
  txId: 'tx',
  nodes: [],
  removed: [],
  graph: { version: 1, nodes: {}, edges: [], views: [], threads: [] },
};

describe('CaptureService', () => {
  let apply: ReturnType<typeof vi.fn>;
  let record: ReturnType<typeof vi.fn>;
  let setMode: ReturnType<typeof vi.fn>;
  let focus: ReturnType<typeof vi.fn>;
  let capture: CaptureService;

  beforeEach(() => {
    apply = vi.fn(async () => OK);
    record = vi.fn();
    setMode = vi.fn();
    focus = vi.fn();

    TestBed.configureTestingModule({
      providers: [
        { provide: VaultService, useValue: { isTauri: true, apply } },
        { provide: HistoryService, useValue: { record } },
        { provide: WorkbenchStore, useValue: { setMode, focus } },
      ],
    });

    capture = TestBed.inject(CaptureService);
  });

  it('creates and focuses a node from the draft', async () => {
    capture.toggle();
    expect(capture.open()).toBe(true);

    capture.setDraft('  一个念头  ');
    await capture.submit();

    expect(apply).toHaveBeenCalledTimes(1);

    const [ops, label] = apply.mock.calls[0];
    expect(label).toBe('capture');
    expect(ops[0].op).toBe('writeNode');
    expect(ops[0].node.blocks[0].content).toBe('一个念头');

    expect(record).toHaveBeenCalledTimes(1);
    expect(setMode).toHaveBeenCalledWith('flow');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(capture.open()).toBe(false);
  });

  it('ignores an empty draft', async () => {
    capture.toggle();
    capture.setDraft('   ');

    await capture.submit();

    expect(apply).not.toHaveBeenCalled();
  });
});
