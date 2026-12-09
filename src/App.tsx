import React, { useState } from 'react';
import { Shield } from 'lucide-react';
import { Sidebar } from './components/layout/Sidebar';
import { TopBar } from './components/layout/TopBar';
import { SubscriptionDetailDrawer } from './components/subscriptions/SubscriptionDetailDrawer';
import { SubscriptionModal } from './components/subscriptions/SubscriptionModal';
import { SubVaultProvider, useSubVault } from './context/SubVaultContext';
import { CalendarPage } from './pages/CalendarPage';
import { CategoriesPage } from './pages/CategoriesPage';
import { DashboardPage } from './pages/DashboardPage';
import { InvoicesPage } from './pages/InvoicesPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { PaymentMethodsPage } from './pages/PaymentMethodsPage';
import { ProvidersPage } from './pages/ProvidersPage';
import { ReportsPage } from './pages/ReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';

const SubVaultShell: React.FC = () => {
  const { activeModule, isSignedOut, signIn, t } = useSubVault();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  if (isSignedOut) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F5F5F7] dark:bg-[#000000] p-6">
        <div className="w-full max-w-sm rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-8 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-[#8B5CF6] to-[#6D28D9] text-white">
            <Shield className="h-6 w-6" />
          </div>
          <h1 className="mt-5 text-xl font-bold text-zinc-900 dark:text-white">
            {t.header.signedOutTitle}
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t.header.signedOutDesc}
          </p>
          <button
            type="button"
            onClick={signIn}
            className="mt-6 w-full rounded-xl bg-[#7C3AED] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] transition-colors"
          >
            {t.header.signBackIn}
          </button>
        </div>
      </div>
    );
  }

  const renderActivePage = () => {
    switch (activeModule) {
      case 'dashboard':
        return <DashboardPage />;
      case 'subscriptions':
        return <SubscriptionsPage key="all" />;
      case 'domains':
        return (
          <SubscriptionsPage
            key="domains"
            presetCategories={['cat_domains']}
            moduleHeading={t.nav.domains}
          />
        );
      case 'servers':
        return (
          <SubscriptionsPage
            key="servers"
            presetCategories={['cat_hosting_vps', 'cat_dedicated', 'cat_cloud']}
            moduleHeading={t.nav.servers}
          />
        );
      case 'software':
        return (
          <SubscriptionsPage
            key="software"
            presetCategories={[
              'cat_software',
              'cat_ai',
              'cat_design',
              'cat_productivity',
              'cat_ssl',
              'cat_security',
            ]}
            moduleHeading={t.nav.software}
          />
        );
      case 'categories':
        return <CategoriesPage />;
      case 'providers':
        return <ProvidersPage />;
      case 'invoices':
        return <InvoicesPage />;
      case 'calendar':
        return <CalendarPage />;
      case 'reports':
        return <ReportsPage />;
      case 'payments':
        return <PaymentMethodsPage />;
      case 'notifications':
        return <NotificationsPage />;
      case 'settings':
        return <SettingsPage />;
    }
  };

  return (
    <div className="flex min-h-screen bg-[#F5F5F7] text-[#09090B] dark:bg-[#000000] dark:text-[#FAFAFA] transition-colors duration-150">
      <Sidebar
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar onOpenMobileMenu={() => setMobileMenuOpen(true)} />

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8">
          <div className="mx-auto max-w-[1440px]">{renderActivePage()}</div>
        </main>
      </div>

      {/* Global Subscription Add/Edit Modal & Inspection Drawer */}
      <SubscriptionModal />
      <SubscriptionDetailDrawer />
    </div>
  );
};

export default function App() {
  return (
    <SubVaultProvider>
      <SubVaultShell />
    </SubVaultProvider>
  );
}
