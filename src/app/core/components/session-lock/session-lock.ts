import { OverlayContainer } from '@angular/cdk/overlay';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, OnDestroy } from '@angular/core';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzSpinModule } from 'ng-zorro-antd/spin';
import { SessionCoordinator } from '../../services/session-coordinator';

// Covers a tab whose session is unconfirmed or over. In a locked tab the routed page stays mounted underneath, so
// its form values survive if the session turns out to be active.
@Component({
  selector: 'app-session-lock',
  imports: [NgTemplateOutlet, NzAlertModule, NzButtonModule, NzSpinModule],
  templateUrl: './session-lock.html',
  styleUrl: './session-lock.scss',
})
export class SessionLock implements OnDestroy {
  private readonly sessionCoordinator = inject(SessionCoordinator);
  // Feature modals, drawers, and dropdowns render here, outside the shell element.
  private readonly overlayContainer = inject(OverlayContainer).getContainerElement();

  // Disabling the page takes the focus away from it.
  private readonly focused = inject(DOCUMENT).activeElement;

  terminating = computed(() => this.sessionCoordinator.state() === 'terminating');
  switchingLogin = this.sessionCoordinator.switchingLogin;
  retryOffered = this.sessionCoordinator.retryOffered;
  storageBlocked = this.sessionCoordinator.storageBlocked;
  // The tab was only away: its deadline has not passed, so most likely it resumes at once. Fixed for as long as the
  // tab stays locked, so that a later check cannot show the page again.
  returning =
    this.sessionCoordinator.state() === 'locked' && Boolean(this.sessionCoordinator.remainingMs());

  constructor() {
    this.overlayContainer.inert = true;
  }

  retry(): void {
    this.sessionCoordinator.retry();
  }

  logout(): void {
    this.sessionCoordinator.logout();
  }

  ngOnDestroy(): void {
    this.overlayContainer.inert = false;
    if (this.focused instanceof HTMLElement && this.focused.isConnected) {
      this.focused.focus({ preventScroll: true });
    }
  }
}
