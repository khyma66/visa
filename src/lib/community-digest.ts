/** Shared, deterministic windowing. All intervals are (start, end] in UTC. */
export const DIGEST_HOURS = [3, 6, 24] as const;
export const DIGEST_INTERVAL = 3 * 60 * 60 * 1000;
export const ARCHIVE_COMMUNITY = 'archive-h1b-visa';
export const ARCHIVE_GROUP = 'H1B Visa 2026, 2027 Community, Discussions';
export const DIGEST_VERSION = 'community-digest-v4';
export type DigestEvent = { id: string; postId: string; kind: 'post' | 'reply'; at: string; title: string; text: string; revision: string };
export type DigestPoint = { category: 'Experiences' | 'Questions' | 'Suggestions'; text: string; source: string; quote: string };
export type DigestWindow = {
  key: '3' | '6' | '24' | 'latest'; start: string; end: string;
  posts: number; replies: number; partial: boolean; points: DigestPoint[];
  sources: { id: string; postId: string; title: string; at: string; kind: 'post' | 'reply' }[];
};
export type CommunityDigest = {
  communityId: string; checkedAt: string; generatedAt: string | null; nextRefreshAt: string;
  latestActivityAt: string | null; windows: DigestWindow[];
  status: 'ready' | 'pending' | 'unavailable'; source: 'archive' | 'community';
};
export type DigestPlan = { key: DigestWindow['key']; start: string; end: string; events: DigestEvent[]; partial: boolean };
export const normalizeDigestText = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
export function digestSlot(now: number) { return Math.floor(now / DIGEST_INTERVAL) * DIGEST_INTERVAL; }
export function validDigestId(value: string) { return value === ARCHIVE_COMMUNITY || /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value); }
export function digestPlans(events: DigestEvent[], now: number, partial = false): DigestPlan[] {
  const end = digestSlot(now);
  const eligible = events.filter(e => Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) <= end)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
  const plan = (key: DigestWindow['key'], to: number, hours: number): DigestPlan => ({
    key, start: new Date(to - hours * 3600000).toISOString(), end: new Date(to).toISOString(), partial,
    events: eligible.filter(e => Date.parse(e.at) > to - hours * 3600000 && Date.parse(e.at) <= to),
  });
  const result = DIGEST_HOURS.map(h => plan(String(h) as '3' | '6' | '24', end, h));
  // Latest means the last 24 hours ending at real activity, never relabelled "today".
  if (eligible.length) result.push(plan('latest', Date.parse(eligible[0].at), 24));
  return result;
}
export async function digestHash(value: unknown) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}
export async function planFingerprint(plans: DigestPlan[]) {
  // Membership matters; clock labels alone do not require another model call.
  return digestHash([DIGEST_VERSION, plans.map(p => [p.key, p.partial, p.events.map(e => [e.id, e.revision])])]);
}
export function validateDigestPoints(value: unknown, events: DigestEvent[]): DigestPoint[] {
  if (!Array.isArray(value)) return [];
  const sources = new Map(events.map(e => [e.id, e]));
  const output: DigestPoint[] = [];
  for (const candidate of value.slice(0, 18)) {
    if (!candidate || typeof candidate !== 'object') continue;
    const { category, text, source, quote } = candidate;
    const evidence = sources.get(source);
    if (!evidence || !['Experiences', 'Questions', 'Suggestions'].includes(category)
      || typeof text !== 'string' || text.length < 12 || text.length > 600
      || typeof quote !== 'string' || quote.length < 12 || quote.length > 700) continue;
    if (!normalizeDigestText(evidence.text).includes(normalizeDigestText(quote))) continue;
    const actor = evidence.kind === 'reply' ? 'commenter' : 'poster';
    const verb = category === 'Questions' ? 'asked' : category === 'Suggestions' ? 'suggested' : 'reported';
    if (!text.startsWith(`A ${actor} ${verb} `)) continue;
    // A reply answering a question must not be rewritten as a question itself.
    if (category === 'Questions' && !/[?]|\b(?:ask(?:ed|ing)?|wonder(?:ed|ing)?|need advice|want to know)\b/i.test(quote)) continue;
    const quotedNumbers = new Set<string>(quote.match(/\d+/g)??[]);
    if ((text.match(/\d+/g)??[]).some(number => !quotedNumbers.has(number))) continue;
    if (/https?:\/\/|\[[0-9]+\]|<[^>]+>|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(text)) continue;
    if (/\b(?:everyone|all users|most people|guaranteed|always|never|most members)\b/i.test(text)) continue;
    if (!output.some(p => p.text === text)) output.push({ category, text: text.trim(), source, quote: quote.trim() });
  }
  return output;
}
export function buildDigest(communityId: string, plans: DigestPlan[], points: DigestPoint[], now: number, generatedAt: string | null): CommunityDigest {
  const latest = plans.find(p => p.key === 'latest');
  return { communityId, source: communityId === ARCHIVE_COMMUNITY ? 'archive' : 'community', status: 'ready',
    checkedAt: new Date(now).toISOString(), generatedAt,
    nextRefreshAt: new Date(digestSlot(now) + DIGEST_INTERVAL).toISOString(),
    latestActivityAt: latest?.end ?? null,
    windows: plans.map(p => {
      const ids = new Set(p.events.map(e => e.id));
      const selected = points.filter(point => ids.has(point.source)).slice(0, 9);
      const used = new Set(selected.map(point => point.source));
      const sources = (selected.length ? p.events.filter(e => used.has(e.id)) : p.events.slice(0, 6))
        .map(({ id, postId, title, at, kind }) => ({ id, postId, title, at, kind }));
      return { key: p.key, start: p.start, end: p.end, posts: p.events.filter(e => e.kind === 'post').length,
        replies: p.events.filter(e => e.kind === 'reply').length, partial: p.partial, points: selected, sources };
    }),
  };
}

/** Preserve exact wording for advice and second-hand claims: conditions matter. */
export function presentCommunityDigest(digest: CommunityDigest): CommunityDigest {
  return {...digest,windows:digest.windows.map(window=>({...window,points:window.points.map(point=>{
    const personal = /\b(?:I\s+(?:am|was|have|had|filed|applied|received|sent|called|got|did)|my\s|we\s|our\s|I've\b|I'm\b)/i.test(point.quote);
    if(point.category==='Questions'||point.category==='Experiences'&&personal)return point;
    const source=window.sources.find(s=>s.id===point.source);
    return {...point,category:'Suggestions' as const,text:`A ${source?.kind==='post'?'poster':'commenter'} wrote: “${point.quote}”`};
  })}))};
}
