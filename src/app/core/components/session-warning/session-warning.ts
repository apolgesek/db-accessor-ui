import { Component, computed, inject, linkedSignal, signal } from '@angular/core';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzModalModule } from 'ng-zorro-antd/modal';
import { SessionCoordinator } from '../../services/session-coordinator';

// Expiry warning: shown during the final two minutes before the idle deadline.
@Component({
  selector: 'app-session-warning',
  imports: [NzAlertModule, NzButtonModule, NzModalModule],
  templateUrl: './session-warning.html',
  styleUrl: './session-warning.scss',
})
export class SessionWarning {
  private readonly sessionCoordinator = inject(SessionCoordinator);

  visible = computed(() => this.sessionCoordinator.state() === 'warning');
  countdown = computed(() => {
    const seconds = Math.ceil((this.sessionCoordinator.remainingMs() ?? 0) / 1_000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  });
  continuing = signal(false);
  // Each warning starts without the failure of an earlier one.
  continueFailed = linkedSignal({ source: this.visible, computation: () => false });

  logout(): void {
    this.sessionCoordinator.logout();
  }

  async continue(): Promise<void> {
    this.continuing.set(true);
    this.continueFailed.set(false);
    try {
      await this.sessionCoordinator.continue();
    } catch {
      this.continueFailed.set(true);
    } finally {
      this.continuing.set(false);
    }
  }
}
