import { TestBed } from '@angular/core/testing';
import { ThemeService } from './theme.service';

describe('ThemeService', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({});
    localStorage.clear();
    document.body.dataset['theme'] = 'paper';
  });

  it('applies and persists the selected theme', () => {
    const theme = TestBed.inject(ThemeService);

    theme.set('ink');

    expect(theme.theme()).toBe('ink');
    expect(document.body.dataset['theme']).toBe('ink');
    expect(localStorage.getItem('maru.theme')).toBe('ink');
  });

  it('toggles between paper and ink', () => {
    const theme = TestBed.inject(ThemeService);

    theme.toggle();
    expect(theme.theme()).toBe('ink');

    theme.toggle();
    expect(theme.theme()).toBe('paper');
  });
});
