'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Compass, Newspaper, NotebookPen, Users } from 'lucide-react';
import { useOwnerAccess } from './OwnerAccessProvider';

/**
 * Top-level tabs for phones and tablets (desktop uses the sidebar).
 * Creating a community lives inside the Community tab, not here.
 */
export function CommunityAddonsNavigation() {
  const pathname = usePathname();
  const { status } = useOwnerAccess();
  if (status === 'owner') return null;
  const tabs = [
    { href: '/us/en/explore', label: 'Explore Communities', short: 'Explore', icon: Compass, active: pathname === '/us/en/explore' || pathname === '/explore' },
    { href: '/my-communities', label: 'My Communities', short: 'Community', icon: Users, active: pathname === '/my-communities' || pathname === '/communities/new' },
    { href: '/us/en/experiences', label: 'Experience', short: 'Experience', icon: NotebookPen, active: pathname === '/us/en/experiences' || pathname === '/experiences' || pathname.startsWith('/experiences/') },
    { href: '/us/en/news', label: 'News', short: 'News', icon: Newspaper, active: pathname === '/us/en/news' || pathname === '/news' },
  ];
  return <div className="community-shortcuts">
    <nav aria-label="Community tools" className="community-tabs">
      {tabs.map(({ href, label, short, icon: Icon, active }) => <Link key={href} href={href} aria-label={label}
        aria-current={active ? 'page' : undefined}
        className={`community-tab ${active ? 'community-tab-active' : ''}`}>
        <Icon size={18} className="shrink-0" aria-hidden="true"/><span className="community-tab-short">{short}</span><span className="community-tab-long">{label}</span>
      </Link>)}
    </nav>
  </div>;
}
