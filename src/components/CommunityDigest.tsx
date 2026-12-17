'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Clock3, Sparkles } from 'lucide-react';
import type { CommunityDigest as Digest, DigestWindow } from '@/lib/community-digest';

export function formatDigestDate(value: string) {
  return new Intl.DateTimeFormat('en-US', { month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit', hour12:false, timeZone:'UTC' }).format(new Date(value));
}
const labels = { '3':'Last 3h', '6':'Last 6h', '24':'Last 24h', latest:'Latest active 24h' };
export function CommunityDigest({communityId}: {communityId: string}) {
  const [data,setData] = useState<Digest | null>(null);
  const [selected,setSelected] = useState<DigestWindow['key']>('3');
  const [error,setError] = useState(''); const [retry,setRetry] = useState(0);
  const [now,setNow] = useState(Date.now());
  useEffect(() => {
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>; let polls=0;
    setData(null); setError('');
    async function load() {
      try {
        const response = await fetch(`/api/dev-digests/${encodeURIComponent(communityId)}`, {signal:controller.signal,cache:'no-store'});
        if (!response.ok) throw new Error('Could not load the recap.');
        const value = await response.json() as Digest;
        if (controller.signal.aborted) return;
        setData(value); setError(''); setNow(Date.now());
        const wait = value.status === 'pending' && polls++ < 20 ? 4000 : Math.max(60000, Date.parse(value.nextRefreshAt)-Date.now()+10000);
        timer=setTimeout(() => { if (document.visibilityState==='visible') void load(); },wait);
      } catch {
        if (!controller.signal.aborted) setError('The recap is temporarily unavailable. You can still browse the discussions below.');
      }
    }
    const focus = () => { clearTimeout(timer); void load(); };
    void load(); globalThis.window.addEventListener('focus',focus);
    return () => { controller.abort(); clearTimeout(timer); globalThis.window.removeEventListener('focus',focus); };
  },[communityId,retry]);
  useEffect(() => { const timer=setInterval(() => setNow(Date.now()),60000); return () => clearInterval(timer); },[]);
  const period = data?.windows.find(w => w.key === selected);
  const hasActivity = period && period.posts+period.replies>0;
  const stale = data?.status === 'ready' && now > Date.parse(data.nextRefreshAt)+120000;
  const wider = data?.windows.find(w => w.key !== 'latest' && Number(w.key)>Number(selected) && w.posts+w.replies>0);
  const latest = data?.windows.find(w => w.key === 'latest');
  return <section aria-labelledby={`digest-heading-${communityId}`} className="my-6 overflow-hidden rounded-xl border border-slate-200 bg-white">
    <div className="border-b border-slate-100 px-5 py-4 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 id={`digest-heading-${communityId}`} className="flex items-center gap-2 text-lg font-semibold text-slate-900"><Sparkles className="text-teal-700" size={19} aria-hidden="true"/>Community recap</h2><span className="flex items-center gap-1.5 text-xs text-slate-500"><Clock3 size={13} aria-hidden="true"/>Refreshes every 3 hours</span></div>
      <div role="group" aria-label="Recap time window" className="mt-4 flex flex-wrap gap-2">{(['3','6','24','latest'] as const).map(key => <button key={key} type="button" disabled={key==='latest'&&!latest} aria-pressed={selected===key} onClick={() => setSelected(key)} className={`min-h-10 rounded-full border px-4 py-2 text-sm font-medium transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-700 disabled:opacity-40 ${selected===key?'border-teal-700 bg-teal-700 text-white':'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>{labels[key]}</button>)}</div>
    </div>
    <div className="px-5 py-5 sm:px-6" aria-live="polite">
      {error ? <p role="alert" className="text-sm text-slate-600">{error} <button onClick={() => setRetry(r=>r+1)} className="font-medium text-teal-700 underline">Retry</button></p>
        : !data || data.status==='pending' ? <div role="status" className="py-3 text-sm text-slate-500">Preparing the community recap… <span className="block mt-1">The first summary takes a moment. Saved recaps open quickly after that.</span></div>
        : data.status==='unavailable' ? <p className="text-sm text-slate-600">A recap isn’t available yet. The next scheduled refresh will try again; discussions are available below.</p>
        : period && <>
          <p className="text-xs leading-5 text-slate-500"><time dateTime={period.start}>{formatDigestDate(period.start)}</time> – <time dateTime={period.end}>{formatDigestDate(period.end)}</time> UTC</p>
          {selected==='latest' && <p className="mt-2 text-sm font-medium text-teal-800">Earlier activity · this is the latest active 24-hour period, not the current day.</p>}
          {stale && <p className="mt-2 text-sm text-amber-800">Refresh delayed. Showing the last saved recap for the dates above.</p>}
          {!hasActivity ? <div className="py-6"><h3 className="font-semibold text-slate-800">No new posts or replies in this window</h3><p className="mt-2 text-sm leading-6 text-slate-600">{data.latestActivityAt ? `Latest activity: ${formatDigestDate(data.latestActivityAt)} UTC.` : 'There are no public discussions in this community yet.'}</p>{(wider||latest) && <button onClick={() => setSelected(wider?.key ?? 'latest')} className="mt-4 rounded-lg border border-teal-200 bg-teal-50 px-4 py-2.5 text-sm font-semibold text-teal-800 hover:bg-teal-100">{wider?`View the last ${wider.key} hours`:'View the latest active 24 hours'} →</button>}</div>
          : <>
            <p className="mt-3 text-xs font-medium text-slate-500">{period.partial?'At least ':''}{period.posts} {period.posts===1?'post':'posts'} · {period.replies} {period.replies===1?'reply':'replies'}</p>
            {period.partial && <p className="mt-2 text-xs leading-5 text-amber-800">High activity: this recap covers a limited set of the newest activity, not every discussion.</p>}
            {period.points.length ? <div className="mt-5 space-y-5">{(['Experiences','Questions','Suggestions'] as const).map(category => {
              const points=period.points.filter(p=>p.category===category); if (!points.length) return null;
              return <div key={category}><h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{category==='Suggestions'?'Member perspectives':category==='Questions'?'Questions raised':'Shared experiences'}</h3><ul className="space-y-3">{points.map((point,i) => {
                const index=period.sources.findIndex(s=>s.id===point.source); const source=period.sources[index];
                return <li key={`${point.source}-${i}`} className="text-sm leading-7 text-slate-700">{point.text}{source && <sup className="ml-1 text-[10px]"><Link href={`/us/en/questions/${encodeURIComponent(source.postId)}`} title={source.title} aria-label={`Source ${index+1}: ${source.title}`} className="font-semibold text-teal-700 hover:underline">{index+1}</Link></sup>}</li>;
              })}</ul></div>;
            })}</div> : <p className="mt-4 text-sm leading-6 text-slate-600">There’s activity in this period, but a checked summary wasn’t available. Open the discussions below.</p>}
            <details className="mt-5 border-t border-slate-100 pt-3"><summary className="cursor-pointer text-xs font-medium text-slate-500">{period.sources.length} source {period.sources.length===1?'discussion':'references'}</summary><ol className="mt-3 space-y-2 text-xs leading-5">{period.sources.map((source,i) => <li key={source.id}><Link className="text-teal-700 hover:underline" href={`/us/en/questions/${encodeURIComponent(source.postId)}`}>{i+1}. {source.title}</Link><span className="ml-2 text-slate-400">{source.kind==='reply'?'Reply · ':''}{formatDigestDate(source.at)} UTC</span></li>)}</ol></details>
          </>}
          <p className="mt-3 border-t border-slate-100 pt-3 text-[11px] leading-5 text-slate-400">AI recap of community discussions. Updated {formatDigestDate(data.checkedAt)} UTC.</p>
        </>}
    </div>
  </section>;
}
