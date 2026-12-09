import { TestBed } from '@angular/core/testing';
import { bytesToBase64 } from '../core/base64';
import { SyncTransport } from './sync-transport.service';

describe('SyncTransport', () => {
  it('parses complete journal lines and ignores noise', () => {
    const transport = TestBed.inject(SyncTransport);
    const data = bytesToBase64(new Uint8Array([1, 2, 3]));
    const chunk = {
      deviceId: 'dev-b',
      start: 0,
      nextOffset: 200,
      data: [
        JSON.stringify({
          seq: 1,
          at: '2026-01-01T00:00:00.000Z',
          doc: 'meta',
          kind: 'update',
          hash: 'abc',
          data,
        }),
        '',
        '{not json',
        JSON.stringify({
          seq: 2,
          at: '2026-01-01T00:00:00.000Z',
          doc: '01J00000000000000000000000',
          kind: 'snapshot',
          hash: 'def',
          data,
        }),
        JSON.stringify({
          seq: 3,
          at: '2026-01-01T00:00:00.000Z',
          doc: '01J00000000000000000000000',
          kind: 'checkpoint',
          hash: 'ghi',
          data,
        }),
        JSON.stringify({
          seq: 4,
          at: '2026-01-01T00:00:00.000Z',
          doc: '../evil',
          kind: 'update',
          hash: 'jkl',
          data,
        }),
      ].join('\n'),
    };

    const entries = transport.parseChunk(chunk);

    expect(entries).toHaveLength(3);
    expect(entries[0].doc).toBe('meta');
    expect(entries[1].kind).toBe('snapshot');
    expect(entries[2].kind).toBe('checkpoint');
    expect(transport.decode(entries[0])).toEqual(new Uint8Array([1, 2, 3]));
  });
});
