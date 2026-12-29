import { Component, OnDestroy, computed, effect, inject, untracked } from '@angular/core';
import { RouterLink, RouterOutlet } from '@angular/router';
import { NzBadgeModule } from 'ng-zorro-antd/badge';
import { NzDropDownModule } from 'ng-zorro-antd/dropdown';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzLayoutModule } from 'ng-zorro-antd/layout';
import { NzMenuModule } from 'ng-zorro-antd/menu';
import { NzSpinModule } from 'ng-zorro-antd/spin';
import { ConfigService } from './core';
import { AuthService } from './core/services/auth.service';
import { DatePipe, NgClass, TitleCasePipe } from '@angular/common';
import { SpinnerService } from './core/services/spinner.service';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { LoadingSkeletonTable } from './core/components/loading-skeleton-table/loading-skeleton-table';
import { RouterEventsService } from './core/services/router-events.service';
import { LoadingSkeletonDefault } from './core/components/loading-skeleton-default/loading-skeleton-default';
import { NotificationService } from './core/services/notification.service';
import { LastSignedInAccountService } from './auth/last-signed-in-account.service';
import { SessionLock } from './core/components/session-lock/session-lock';
import { SessionWarning } from './core/components/session-warning/session-warning';
import { SessionCoordinator } from './core/services/session-coordinator';
import { ActivityReporter } from './core/services/activity-reporter';

@Component({
  selector: 'app-root',
  imports: [
    RouterLink,
    RouterOutlet,
    NzBadgeModule,
    NzDropDownModule,
    NzIconModule,
    NzLayoutModule,
    NzMenuModule,
    NzSpinModule,
    NgClass,
    DatePipe,
    TitleCasePipe,
    NzButtonModule,
    NzAlertModule,
    LoadingSkeletonTable,
    LoadingSkeletonDefault,
    SessionLock,
    SessionWarning,
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnDestroy {
  private readonly configService = inject(ConfigService);
  private readonly authService = inject(AuthService);
  private readonly spinnerService = inject(SpinnerService);
  private readonly routerEventsService = inject(RouterEventsService);
  private readonly notificationService = inject(NotificationService);
  private readonly lastSignedInAccountService = inject(LastSignedInAccountService);
  private readonly sessionCoordinator = inject(SessionCoordinator);
  private readonly activityReporter = inject(ActivityReporter);

  appVersion = this.configService.version;
  notifications = this.notificationService.notifications;
  unreadNotifications = this.notificationService.unreadNotifications;
  notificationCount = this.notificationService.notificationCount;
  latestNotifications = computed(() => this.notifications().slice(0, 5));
  sessionState = this.sessionCoordinator.state;
  // The page is covered and disabled: the session is unconfirmed, or already ended.
  isCovered = computed(
    () => this.sessionState() === 'locked' || this.sessionState() === 'terminating',
  );
  storageBlocked = this.sessionCoordinator.storageBlocked;

  constructor() {
    this.activityReporter.start();

    // Notifications start only once the backend confirms the browser login session.
    effect(() => {
      if (this.sessionCoordinator.sessionId()) {
        untracked(() => {
          this.notificationService.loadNotifications();
          this.notificationService.connect(this.sessionCoordinator);
        });
      }
    });
  }

  ngOnDestroy(): void {
    this.activityReporter.stop();
    this.notificationService.closeConnection();
  }

  get isAuthenticated() {
    return this.authService.isAuthenticated;
  }

  get username() {
    return this.authService.username;
  }

  get email() {
    return this.authService.email;
  }

  get isAdmin() {
    return this.authService.isAdmin();
  }

  get isLoading() {
    return this.spinnerService.isLoading;
  }

  get skeletonType() {
    return this.routerEventsService.skeletonType;
  }

  retrySession(): void {
    this.sessionCoordinator.retry();
  }

  logout(): void {
    this.sessionCoordinator.logout();
  }
}
