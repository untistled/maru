import { TestBed } from '@angular/core/testing';
import { OnboardingService } from './onboarding.service';

describe('OnboardingService', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({});
    localStorage.clear();
  });

  it('opens on request and remembers a finished guide', () => {
    const onboarding = TestBed.inject(OnboardingService);

    onboarding.openGuide();
    expect(onboarding.open()).toBe(true);

    onboarding.finish();

    expect(onboarding.open()).toBe(false);
    expect(onboarding.seen()).toBe(true);
    expect(localStorage.getItem('maru.onboarding.seen')).toBe('1');
  });

  it('treats skip as finished', () => {
    const onboarding = TestBed.inject(OnboardingService);

    onboarding.openGuide();
    onboarding.skip();

    expect(onboarding.open()).toBe(false);
    expect(onboarding.seen()).toBe(true);
  });
});
