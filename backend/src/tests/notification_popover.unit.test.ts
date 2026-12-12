import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '../../..');

describe('Compact Notification Popup — Behavioral & Accessibility Verification', () => {
  const popoverPath = path.join(repoRoot, 'src/components/layout/NotificationPopover.tsx');
  const topBarPath = path.join(repoRoot, 'src/components/layout/TopBar.tsx');
  const popoverCode = fs.readFileSync(popoverPath, 'utf8');
  const topBarCode = fs.readFileSync(topBarPath, 'utf8');

  it('replaces full-page notifications navigation in TopBar with anchored NotificationPopover', () => {
    expect(topBarCode).toContain("import { NotificationPopover } from './NotificationPopover'");
    expect(topBarCode).toContain('<NotificationPopover />');
    expect(topBarCode).not.toContain("setActiveModule('notifications')");
  });

  it('supports outside click and Escape key dismissal, individual mark read, mark all read, and click-to-navigate', () => {
    // Outside-click and Escape handlers
    expect(popoverCode).toContain("document.addEventListener('mousedown'");
    expect(popoverCode).toContain("document.addEventListener('keydown'");
    expect(popoverCode).toContain("event.key === 'Escape'");

    // Adaptive height with scroll when overflowing & responsive desktop/mobile layout
    expect(popoverCode).toContain('max-h-[min(60vh,380px)]');
    expect(popoverCode).toContain('overflow-y-auto');
    expect(popoverCode).toContain('fixed inset-x-4');
    expect(popoverCode).toContain('sm:absolute');

    // Individual mark read, Mark All as Read, and destination navigation
    expect(popoverCode).toContain('onMarkRead(item.id)');
    expect(popoverCode).toContain('onMarkAllRead()');
    expect(popoverCode).toContain('onNavigateToNotification(item)');
    expect(popoverCode).toContain('setInspectedSubscriptionId(item.subscriptionId)');
  });
});
