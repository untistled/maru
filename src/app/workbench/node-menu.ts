import { Component, inject } from '@angular/core';
import { NodeMenuService } from './node-menu.service';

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
        title="节点操作"
        (pointerenter)="menu.keepHover()"
        (pointerleave)="menu.leave()"
        (click)="menu.openFromHover()"
      >
        ⋯
      </button>
    }

    @if (menu.menu(); as popup) {
      <div class="node-menu-backdrop" (pointerdown)="menu.close()"></div>
      <div class="node-menu" role="menu" [style.left.px]="popup.x" [style.top.px]="popup.y">
        <div class="node-menu-title">{{ popup.node.title }}</div>
        <button type="button" class="menu-item" (click)="menu.openDocument(popup.node)">
          打开文档
        </button>
        <button type="button" class="menu-item" (click)="menu.createChild(popup.node)">
          新建子节点
        </button>
        <button type="button" class="menu-item" (click)="menu.togglePark(popup.node)">
          {{ popup.node.status === 'parked' ? '恢复停泊' : '停泊' }}
        </button>
        <button type="button" class="menu-item" (click)="menu.copyReference(popup.node)">
          复制块引用
        </button>
        <button type="button" class="menu-item" (click)="menu.locateInFlow(popup.node)">
          在 Flow 中定位
        </button>
        <span class="menu-sep"></span>
        <button type="button" class="menu-item danger" (click)="menu.deleteNode(popup.node)">
          删除节点
        </button>
      </div>
    }
  `,
})
export class NodeMenu {
  readonly menu = inject(NodeMenuService);
}
