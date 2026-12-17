import { DurableObject } from 'cloudflare:workers';
import { buildDigest, digestPlans, planFingerprint, digestSlot, DIGEST_VERSION, validDigestId, type CommunityDigest, type DigestPoint } from '../lib/community-digest';
import { loadDigestEvents, isDigestDevelopment, digestEvidenceStillPublic, nextDigestRefresh, publicDigestCommunity } from '../lib/community-digest-data';
import { generateDigestPoints } from '../lib/community-digest-model';

type SavedDigest = { version: string; digest: CommunityDigest; fingerprint: string; points: DigestPoint[]; revisions: Record<string,string> };

/** One object per public community. Its durable lease deduplicates generation. */
export class CommunityDigests extends DurableObject<Cloudflare.Env & { NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?: string; GROQ_API_KEY?: string }> {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env & { NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?: string; GROQ_API_KEY?: string }) {
    super(ctx, env);
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS digest_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  private readState<T>(key: string): T | undefined {
    const rows = this.ctx.storage.sql.exec<{value: string}>('SELECT value FROM digest_state WHERE key=?', key).toArray();
    return rows.length ? JSON.parse(rows[0].value) as T : undefined;
  }
  private writeState(key: string, value: unknown) {
    this.ctx.storage.sql.exec('INSERT INTO digest_state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
  }
  /** Used only by refresh jobs, never on the cached read path. */
  async reserveModelCalls(day: string, count: number): Promise<boolean> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isInteger(count) || count < 1 || count > 8) return false;
    const budget = this.readState<{day: string; calls: number}>('budget');
    const used = budget?.day === day ? budget.calls : 0;
    if (used + count > 200) return false;
    this.writeState('budget', { day, calls: used + count });
    return true;
  }
  async read(communityId: string): Promise<CommunityDigest | null> {
    if (!isDigestDevelopment(this.env) || !validDigestId(communityId) || !await publicDigestCommunity(this.env, communityId)) return null;
    const storedId = this.readState<string>('community');
    if (storedId && storedId !== communityId) throw new Error('community_mismatch');
    if (!storedId) this.writeState('community', communityId);
    const now = Date.now();
    const saved = this.readState<SavedDigest>('published');
    const attempt = this.readState<{slot:number;count:number;version:string}>('attempt_v2');
    // Reads only schedule a bounded background alarm. They never wait for inference.
    const scheduled = await this.ctx.storage.getAlarm();
    const needsRun = !attempt || attempt.version!==DIGEST_VERSION || attempt.slot<digestSlot(now);
    if (needsRun && (scheduled===null || scheduled>now+1000)) await this.ctx.storage.setAlarm(now+100);
    else if (scheduled===null) await this.ctx.storage.setAlarm(nextDigestRefresh(now));
    if (saved?.version===DIGEST_VERSION && await digestEvidenceStillPublic(this.env, communityId, saved.revisions)) return saved.digest;
    // An edited, deleted or no-longer-public source immediately hides saved text.
    if (saved) this.ctx.storage.sql.exec('DELETE FROM digest_state WHERE key=?', 'published');
    const pending = buildDigest(communityId, digestPlans([], now), [], now, null);
    pending.status = this.readState<string>('error') ? 'unavailable' : 'pending';
    return pending;
  }
  async alarm(): Promise<void> {
    if (!isDigestDevelopment(this.env)) return;
    const communityId = this.readState<string>('community');
    if (!communityId || !validDigestId(communityId)) return;
    const now = Date.now(); const slot = digestSlot(now);
    // This write happens synchronously before any network await, and survives eviction.
    const priorAttempt = this.readState<{slot:number;count:number;retryAt:number;version:string}>('attempt_v2');
    const count = priorAttempt?.slot === slot && priorAttempt.version===DIGEST_VERSION ? priorAttempt.count : 0;
    const saved = this.readState<SavedDigest>('published');
    if (count >= 2 || (count > 0 && (saved && Date.parse(saved.digest.checkedAt)>=slot || now<(priorAttempt?.retryAt??0)))) {
      await this.ctx.storage.setAlarm(nextDigestRefresh(now)); return;
    }
    this.writeState('attempt_v2', {slot,count:count+1,retryAt:now+60000,version:DIGEST_VERSION});
    await this.ctx.storage.setAlarm(nextDigestRefresh(now));
    try {
      if (!await publicDigestCommunity(this.env, communityId)) {
        this.ctx.storage.sql.exec('DELETE FROM digest_state'); await this.ctx.storage.deleteAlarm(); return;
      }
      const loaded = await loadDigestEvents(this.env, communityId, now);
      const sorted = loaded.events.sort((a,b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
      // Hard budget: at most 120 activity excerpts and eight model calls per refresh.
      // If exceeded, disclose partial coverage with lower-bound activity counts.
      const events = sorted.slice(0,120);
      const plans = digestPlans(events, now, loaded.partial || sorted.length > 120);
      const fingerprint = await planFingerprint(plans);
      const previous = this.readState<SavedDigest>('published');
      let points: DigestPoint[] = [];
      let generatedAt: string | null = null;
      if (previous?.fingerprint === fingerprint) {
        points = previous.points; generatedAt = previous.digest.generatedAt;
      } else if (events.length) {
        const calls = Math.ceil(events.length / 30) * 2;
        if (!this.env.COMMUNITY_DIGESTS) throw new Error('digest_store_unconfigured');
        const budget = this.env.COMMUNITY_DIGESTS.getByName('daily-model-budget') as DurableObjectStub<CommunityDigests>;
        if (!await budget.reserveModelCalls(new Date(now).toISOString().slice(0,10), calls)) throw new Error('daily_budget_reached');
        // Secret stays in the Worker; it is never copied into the summary or browser.
        const key = this.env.GROQ_API_KEY;
        if (!key) throw new Error('model_not_configured');
        points = await generateDigestPoints(key, events);
        generatedAt = new Date().toISOString();
      }
      const digest = buildDigest(communityId, plans, points, now, generatedAt);
      const used = new Set(digest.windows.flatMap(w => w.sources.map(s => s.id)));
      const revisions = Object.fromEntries(events.filter(e => used.has(e.id)).map(e => [e.id,e.revision]));
      // Revalidate before publication too: moderation can change during inference.
      if (!await digestEvidenceStillPublic(this.env, communityId, revisions)) throw new Error('source_changed');
      this.writeState('published', { version:DIGEST_VERSION, digest, fingerprint, points, revisions } satisfies SavedDigest);
      this.ctx.storage.sql.exec('DELETE FROM digest_state WHERE key=?', 'error');
      this.writeState('last_success', now);
      console.log(JSON.stringify({ event: 'community_digest_refresh', communityId, result: 'ready', reused: previous?.fingerprint === fingerprint, events: events.length, points: points.length }));
    } catch (error) {
      this.writeState('error', 'refresh_failed');
      if (count===0) await this.ctx.storage.setAlarm(now+60000);
      // Keep the last verified artifact with its original dates. Never stamp it fresh.
      console.error(JSON.stringify({ event: 'community_digest_refresh', communityId, result: 'failed', reason: error instanceof Error ? error.message.slice(0,80) : 'unknown' }));
    }
  }
}
