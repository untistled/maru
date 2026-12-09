import {
  AfterViewInit,
  Component,
  ElementRef,
  HostListener,
  OnInit,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { AtlasReal } from './atlas-real/atlas-real';
import { CanvasSpike } from './canvas-spike/canvas-spike';
import { EditorSpike } from './editor-spike/editor-spike';
import { FlowReal } from './flow-real/flow-real';
import { initMaruMockup } from './maru-mockup';
import { Onboarding } from './onboarding/onboarding';
import { OnboardingService } from './onboarding/onboarding.service';
import { VaultSpike } from './vault-spike/vault-spike';
import { VaultService } from './services/vault.service';
import { GlobalSearch } from './search/global-search';
import { SearchService } from './search/search.service';
import { SettingsPanel } from './settings/settings-panel';
import { SyncService } from './sync/sync.service';
import { NodeMenu } from './workbench/node-menu';
import { CaptureService } from './workbench/capture.service';
import { WorkbenchStore } from './workbench/workbench.store';

@Component({
  selector: 'app-root',
  imports: [
    AtlasReal,
    CanvasSpike,
    EditorSpike,
    FlowReal,
    VaultSpike,
    GlobalSearch,
    NodeMenu,
    Onboarding,
    SettingsPanel,
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements AfterViewInit, OnInit {
  readonly store = inject(WorkbenchStore);
  readonly vault = inject(VaultService);
  readonly capture = inject(CaptureService);
  readonly search = inject(SearchService);
  readonly onboarding = inject(OnboardingService);
  // Instantiated for its side effect: it owns the polling timer and transport.
  private readonly sync = inject(SyncService);

  @ViewChild('captureInput')
  private captureInput?: ElementRef<HTMLInputElement>;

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

  ngOnInit(): void {
    if (!this.spike() && !this.mockup()) {
      this.onboarding.maybeAutoOpen();
    }
  }

  ngAfterViewInit(): void {
    if (this.mockup()) {
      initMaruMockup();
    }
  }

  @HostListener('document:pointerdown', ['$event'])
  closeOpenMenus(event: PointerEvent): void {
    if (event.target instanceof Element && event.target.closest('details')) {
      return;
    }

    document.querySelectorAll<HTMLDetailsElement>('details[open]').forEach((details) => {
      details.open = false;
    });
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.search.open()) {
      event.preventDefault();
      this.search.close();
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.search.toggle();
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      this.capture.toggle();

      if (this.capture.open()) {
        window.setTimeout(() => this.captureInput?.nativeElement.focus(), 0);
      }
    }
  }
}
