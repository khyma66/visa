import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CommunityDigest } from '@/components/CommunityDigest';
import { ARCHIVE_COMMUNITY, ARCHIVE_GROUP } from '@/lib/community-digest';
import { redactDigestText, digestArchivePosts, digestArchiveReplyCount } from '@/lib/community-digest-data';
export const metadata = { title:'H1B community archive', robots:{index:false,follow:false} };
export default function ArchiveCommunityPage() {
  if (process.env.NEXT_PUBLIC_DEPLOYMENT_TARGET !== 'development-sandbox') notFound();
  const posts = digestArchivePosts()
    .sort((a,b) => b.created_at.localeCompare(a.created_at));
  return <main className="page-shell">
    <Link href="/us/en/explore" className="text-sm font-medium text-teal-700 hover:underline">← Explore communities</Link>
    <header className="mt-5 rounded-xl border border-slate-200 bg-white px-5 py-6 sm:px-7"><p className="text-xs font-semibold uppercase tracking-wide text-teal-700">Community archive</p><h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">H1B visa community</h1><p className="mt-3 max-w-2xl text-sm leading-6 text-slate-600">Past discussions from {ARCHIVE_GROUP}. Explore what people asked, the experiences they shared, and suggestions in their replies.</p><p className="mt-4 text-xs text-slate-500">{posts.length.toLocaleString()} archived posts · Original activity dates preserved</p></header>
    <CommunityDigest communityId={ARCHIVE_COMMUNITY}/>
    <section className="rounded-xl border border-slate-200 bg-white"><h2 className="border-b border-slate-100 p-5 text-lg font-semibold">Latest archive discussions</h2><ul className="divide-y divide-slate-100">{posts.slice(0,12).map(q => <li key={q.id} className="px-5 py-4"><Link href={`/us/en/questions/${encodeURIComponent(q.id)}`} className="text-sm font-medium leading-6 text-slate-800 hover:text-teal-700 hover:underline">{redactDigestText(q.title)}</Link><p className="mt-1 text-xs text-slate-400"><time dateTime={q.created_at}>{new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'}).format(new Date(q.created_at))}</time> · {digestArchiveReplyCount(q.id)} saved replies</p></li>)}</ul></section>
  </main>;
}
