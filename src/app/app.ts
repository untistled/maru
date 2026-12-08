import { AfterViewInit, Component, inject, signal } from '@angular/core';
import { AtlasReal } from './atlas-real/atlas-real';
import { CanvasSpike } from './canvas-spike/canvas-spike';
import { EditorSpike } from './editor-spike/editor-spike';
import { FlowReal } from './flow-real/flow-real';
import { initMaruMockup } from './maru-mockup';
import { VaultSpike } from './vault-spike/vault-spike';
import { VaultService } from './services/vault.service';
import { WorkbenchStore } from './workbench/workbench.store';

@Component({
  selector: 'app-root',
  imports: [AtlasReal, CanvasSpike, EditorSpike, FlowReal, VaultSpike],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements AfterViewInit {
  readonly store = inject(WorkbenchStore);
  readonly vault = inject(VaultService);

  readonly spike = signal(new URLSearchParams(window.location.search).get('spike') ?? '');

  readonly mockup = signal(new URLSearchParams(window.location.search).get('mockup') === '1');

  constructor() {
    if (
      typeof document !== 'undefined' &&
      new URLSearchParams(window.location.search).get('still') === '1'
    ) {
      document.body.classList.add('still');
    }
  }

  ngAfterViewInit(): void {
    if (this.mockup()) {
      initMaruMockup();
    }
  }
}
