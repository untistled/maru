import { Component, ElementRef, ViewChild, effect, inject } from '@angular/core';
import { SearchService } from './search.service';

@Component({
  selector: 'app-global-search',
  templateUrl: './global-search.html',
  styleUrl: './global-search.scss',
})
export class GlobalSearch {
  readonly search = inject(SearchService);

  @ViewChild('searchInput')
  private input?: ElementRef<HTMLInputElement>;

  constructor() {
    effect(() => {
      if (this.search.open()) {
        window.setTimeout(() => this.input?.nativeElement.focus(), 0);
      }
    });
  }
}
