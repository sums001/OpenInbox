import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { useSession } from './lib/session';
import { syncPushSubscription } from './lib/push';
import { errorText } from './lib/api';
import { PageSpinner } from './components/ui/misc';
import { Button } from './components/ui/button';
import { SetupPage } from './pages/setup/SetupPage';
import { LoginPage } from './pages/auth/LoginPage';
import { RecoverPage } from './pages/auth/RecoverPage';
import { TwoFactorPage } from './pages/auth/TwoFactorPage';
import { ChangePasswordPage } from './pages/auth/ChangePasswordPage';
import { AppShell } from './components/layout/AppShell';

// Larger areas load on demand (the mail client pulls in the rich text editor).
const MailPage = lazy(() => import('./pages/mail/MailPage'));
const CalendarPage = lazy(() => import('./pages/calendar/CalendarPage'));
const AdminRoutes = lazy(() => import('./pages/admin/AdminRoutes'));
const SettingsPage = lazy(() => import('./pages/settings/SettingsPage'));

export function App() {
  const { data: session, isLoading, error, refetch } = useSession();

  useEffect(() => {
    const favicon = session?.faviconUrl;
    let link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
    if (favicon) {
      if (!link) {
        link = document.createElement('link');
        link.rel = 'icon';
        document.head.appendChild(link);
      }
      // A custom favicon may be PNG or ICO: let the browser detect the type.
      link.removeAttribute('type');
      link.href = favicon;
    } else if (link && link.getAttribute('href') !== '/favicon.svg') {
      link.type = 'image/svg+xml';
      link.href = '/favicon.svg';
    }
  }, [session?.faviconUrl]);

  if (isLoading) return <PageSpinner />;
  if (!session) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm text-muted">OpenInbox could not reach its API: {errorText(error)}</p>
        <Button onClick={() => refetch()}>Try again</Button>
      </div>
    );
  }
  if (!session.setupComplete) {
    return (
      <Routes>
        <Route path="*" element={<SetupPage />} />
      </Routes>
    );
  }
  const user = session.user;
  if (!user) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/recover" element={<RecoverPage />} />
        <Route path="*" element={<Navigate to={`/login${location.pathname !== '/' ? `?next=${encodeURIComponent(location.pathname + location.search)}` : ''}`} replace />} />
      </Routes>
    );
  }
  if (user.mfaPending) return <TwoFactorPage />;
  if (user.mustChangePassword) return <ChangePasswordPage forced />;
  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const calendarAvailable = session.calendarGlobalEnabled !== false && user.calendarEnabled === true;
  const rawStart = user.preferences?.startPage;
  const startPage =
    rawStart === 'calendar'
      ? calendarAvailable ? '/calendar' : '/mail'
      : rawStart === 'mail'
        ? '/mail'
        : isAdmin
          ? '/admin'
          : '/mail';
  return (
    <Suspense fallback={<PageSpinner />}>
      <PushSync />
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/mail/*" element={<MailPage />} />
          <Route path="/calendar/*" element={<CalendarPage />} />
          {isAdmin && <Route path="/admin/*" element={<AdminRoutes />} />}
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Navigate to={startPage} replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

// Once signed in: tells the server about this browser's push subscription if it changed.
function PushSync() {
  useEffect(() => {
    syncPushSubscription().catch(() => undefined);
  }, []);
  return null;
}
