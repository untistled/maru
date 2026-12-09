import {
  Component,
  ElementRef,
  HostListener,
  ViewChild,
  effect,
  inject,
  signal,
} from '@angular/core';
import { ASSOCIATION_TYPES, NodeMenuService } from './node-menu.service';

@Component({
  selector: 'app-node-menu',
  template: `
    @if (menu.hover(); as hover) {
      <button
        type="button"
        class="node-hover-more"
        [style.left.px]="hover.x"
        [style.top.px]="hover.y"
        aria-label="节点操作"
        aria-haspopup="menu"
        title="节点操作"
        (pointerenter)="menu.keepHover()"
        (pointerleave)="menu.leave()"
        (focus)="menu.keepHover()"
        (blur)="menu.leave()"
        (click)="menu.openFromHover()"
      >
        <svg class="more-dots" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="3" cy="8" r="1.15" />
          <circle cx="8" cy="8" r="1.15" />
          <circle cx="13" cy="8" r="1.15" />
        </svg>
      </button>
    }

    @if (menu.menu(); as popup) {
      <div class="node-menu-backdrop" (pointerdown)="menu.close()"></div>
      <div
        #menuPanel
        class="node-menu"
        role="menu"
        [style.left.px]="popup.x"
        [style.top.px]="popup.y"
      >
        @if (relationOpen()) {
          <div class="node-menu-title">关联类型</div>
          @for (type of associationTypes; track type.value) {
            <button
              type="button"
              class="menu-item"
              role="menuitem"
              (click)="menu.createAssociation(popup.node, type.value)"
            >
              {{ type.label }}
            </button>
          }
          <span class="menu-sep"></span>
          <button type="button" class="menu-item" role="menuitem" (click)="back()">返回</button>
        } @else {
          <div class="node-menu-title">{{ popup.node.title }}</div>
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            (click)="menu.openDocument(popup.node)"
          >
            打开文档
          </button>
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            (click)="menu.exportNode(popup.node)"
          >
            导出 Markdown
          </button>
          <span class="menu-sep"></span>
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            (click)="menu.createChild(popup.node)"
          >
            新建子节点
          </button>
          <button type="button" class="menu-item" role="menuitem" (click)="openRelations()">
            新建关联…
          </button>
          <span class="menu-sep"></span>
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            (click)="menu.togglePark(popup.node)"
          >
            {{ popup.node.status === 'parked' ? '恢复停泊' : '停泊' }}
          </button>
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            (click)="menu.copyReference(popup.node)"
          >
            复制块引用
          </button>
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            (click)="menu.locateInFlow(popup.node)"
          >
            在 Flow 中定位
          </button>
          <span class="menu-sep"></span>
          <button
            type="button"
            class="menu-item danger"
            role="menuitem"
            (click)="menu.deleteNode(popup.node)"
          >
            删除节点
          </button>
        }
      </div>
    }
  `,
})
export class NodeMenu {
  readonly menu = inject(NodeMenuService);
  readonly associationTypes = ASSOCIATION_TYPES;
  readonly relationOpen = signal(false);

  @ViewChild('menuPanel')
  private panel?: ElementRef<HTMLElement>;

  constructor() {
    effect(() => {
      if (this.menu.menu()) {
        this.focusFirst();
      }
    });

    effect(() => {
      if (!this.menu.menu()) {
        this.relationOpen.set(false);
      }
    });

    effect(() => {
      if (this.relationOpen()) {
        this.focusFirst();
      }
    });
  }

  openRelations(): void {
    this.relationOpen.set(true);
  }

  back(): void {
    this.relationOpen.set(false);
    this.focusFirst();
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.menu.menu()) {
      event.preventDefault();

      if (this.relationOpen()) {
        this.back();
      } else {
        this.menu.close();
      }
      return;
    }

    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) {
      return;
    }

    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const card = active?.closest<HTMLElement>('[data-node-id]');
    const id = card?.dataset['nodeId'];

    if (!card || !id) {
      return;
    }

    const rect = card.getBoundingClientRect();
    this.menu.openById(id, rect.right - 12, rect.top + 12);
    event.preventDefault();
  }

  private focusFirst(): void {
    window.setTimeout(() => {
      this.panel?.nativeElement.querySelector<HTMLButtonElement>('.menu-item')?.focus();
    }, 0);
  }
}
