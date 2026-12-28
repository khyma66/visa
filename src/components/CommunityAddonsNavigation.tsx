'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { Compass, Newspaper, NotebookPen, Users } from 'lucide-react';
import { experienceFeedHref } from '@/lib/post-categories';
import { useOwnerAccess } from './OwnerAccessProvider';

/** Phone and tablet tabs; the desktop sidebar carries the same destinations. */
export function CommunityAddonsNavigation() {
  const pathname = usePathname();
  const params = useSearchParams();
  const { status } = useOwnerAccess();
  if (status === 'owner') return null;
  const tabs = [
    { href: '/us/en/explore', label: 'Explore', icon: Compass, active: pathname === '/us/en/explore' },
    { href: experienceFeedHref(params.get('visa')), label: 'Experience', icon: NotebookPen, active: /^(?:\/us\/en)?\/experiences(?:\/|$)/.test(pathname) },
    { href: '/my-communities', label: 'Community', icon: Users, active: pathname === '/my-communities' || pathname === '/communities/new' || pathname.startsWith('/us/en/c/') },
    { href: '/us/en/news', label: 'News', icon: Newspaper, active: pathname === '/us/en/news' },
  ];
  return <div className="community-shortcuts">
    <nav aria-label="Community tools" className="community-tabs">
      {tabs.map(({ href, label, icon: Icon, active }) => <Link key={label} href={href} prefetch={false} aria-current={active ? 'page' : undefined} className="community-tab">
        <Icon size={18} aria-hidden="true"/><span>{label}</span>
      </Link>)}
    </nav>
  </div>;
}
