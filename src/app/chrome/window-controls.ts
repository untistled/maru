import { Component, inject } from '@angular/core';
import { WindowChrome } from './window-chrome';

@Component({
  selector: 'app-window-controls',
  template: `
    @if (chrome.visible()) {
      <div class="window-controls" role="group" aria-label="窗口控制">
        <button type="button" title="最小化" aria-label="最小化" (click)="chrome.minimize()">
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 6.5h8" />
          </svg>
        </button>
        <button
          type="button"
          [title]="chrome.maximized() ? '还原' : '最大化'"
          [attr.aria-label]="chrome.maximized() ? '还原' : '最大化'"
          (click)="chrome.toggleMaximize()"
        >
          @if (chrome.maximized()) {
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M4 2.5h5.5V8H7" />
              <path d="M2.5 4H8v5.5H2.5z" />
            </svg>
          } @else {
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M3 3h6v6H3z" />
            </svg>
          }
        </button>
        <button
          type="button"
          class="window-close"
          title="关闭"
          aria-label="关闭"
          (click)="chrome.close()"
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M3 3l6 6M9 3l-6 6" />
          </svg>
        </button>
      </div>
    }
  `,
})
export class WindowControls {
  readonly chrome = inject(WindowChrome);
}
