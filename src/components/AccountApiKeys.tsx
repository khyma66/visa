'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { useAuth } from './AuthProvider';
import { getSupabase } from '@/lib/supabase/client';

// Personal API keys for automation (n8n, scripts). The database stores only a
// hash; the full key is shown once, right after it is created.
export const MAX_API_KEYS = 5;
type ApiKey = { id: string; label: string; prefix: string; created_at: string; last_used_at: string | null };
type Created = ApiKey & { token: string };
type RpcName = 'list_member_api_keys' | 'create_member_api_key' | 'revoke_member_api_key';

const control = 'rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
class KeyError extends Error { constructor(message: string, readonly missing = false) { super(message); } }

async function keyRpc(name: RpcName, args: Record<string, unknown> = {}): Promise<unknown> {
  const { data, error } = await getSupabase().rpc(name, args);
  if (!error) return data;
  if (error.code === 'PGRST202' || error.code === '42883') throw new KeyError('API keys are not available yet.', true);
  if (error.code === '54000') throw new KeyError(`You can have up to ${MAX_API_KEYS} keys. Revoke one to create another.`);
  if (error.code === '22023') throw new KeyError('Name your key in 1 to 60 characters.');
  if (error.code === '42501') throw new KeyError('Sign in with a verified email or phone to manage API keys.');
  throw new KeyError('API keys are temporarily unavailable. Please try again.');
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validKey = (row: unknown): row is ApiKey => {
  const key = row as ApiKey | null;
  return Boolean(key && typeof key.id === 'string' && UUID.test(key.id) && typeof key.label === 'string' && /^vtk_[A-Za-z0-9_-]{8}$/.test(key.prefix)
    && typeof key.created_at === 'string' && (key.last_used_at === null || typeof key.last_used_at === 'string'));
};
const when = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function AccountApiKeys() {
  const { user, demoMode } = useAuth();
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [label, setLabel] = useState('');
  const [created, setCreated] = useState<Created | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [copied, setCopied] = useState(false);
  const scope = useRef(user?.id); scope.current = user?.id;
  const [origin, setOrigin] = useState('https://visathreads.com');
  useEffect(() => { setOrigin(window.location.origin); }, []);
  useEffect(() => {
    if (!user || demoMode) return;
    let active = true;
    setKeys(null); setError(''); setMissing(false);
    void keyRpc('list_member_api_keys').then(value => {
      if (!active) return;
      if (!Array.isArray(value) || value.length > 20 || !value.every(validKey)) throw new KeyError('Your keys could not be checked. Please try again.');
      setKeys(value);
    }).catch(reason => { if (!active) return; setMissing(reason instanceof KeyError && reason.missing); setError(reason instanceof Error ? reason.message : 'Your keys could not be loaded.'); });
    return () => { active = false; };
  }, [user?.id, demoMode, revision]);

  const subject = user?.id;
  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy || !keys || !subject) return;
    const name = label.replace(/\s+/g, ' ').trim();
    if (!name || name.length > 60) { setError('Name your key in 1 to 60 characters.'); return; }
    setBusy(true); setError(''); setMessage(''); setCopied(false);
    try {
      const value = await keyRpc('create_member_api_key', { p_label: name }) as Created;
      if (scope.current !== subject) return;
      if (!validKey(value) || !/^vtk_[A-Za-z0-9_-]{43}$/.test(value.token) || !value.token.startsWith(value.prefix)) throw new KeyError('The new key could not be confirmed. Reload to check your keys.');
      setCreated(value); setLabel(''); setConfirming(null);
      const { token: _token, ...listed } = value;
      setKeys(rows => [listed, ...(rows ?? [])]);
    } catch (reason) { if (scope.current === subject) setError(reason instanceof Error ? reason.message : 'The key could not be created.'); }
    finally { if (scope.current === subject) setBusy(false); }
  }
  async function revoke(key: ApiKey) {
    if (busy || !subject) return;
    if (confirming !== key.id) { setConfirming(key.id); return; }
    setBusy(true); setError(''); setMessage('');
    try {
      await keyRpc('revoke_member_api_key', { p_id: key.id });
      if (scope.current !== subject) return;
      setKeys(rows => (rows ?? []).filter(row => row.id !== key.id)); setConfirming(null);
      if (created?.id === key.id) setCreated(null);
      setMessage(`Revoked “${key.label}”. Automations using it now get a 403 error.`);
    } catch (reason) { if (scope.current === subject) setError(reason instanceof Error ? reason.message : 'The key could not be revoked.'); }
    finally { if (scope.current === subject) setBusy(false); }
  }
  async function copy() {
    if (!created) return;
    try { await navigator.clipboard.writeText(created.token); setCopied(true); }
    catch { setCopied(false); setError('Copy failed. Select the key and copy it manually.'); }
  }

  return <section id="api-keys" aria-labelledby="api-keys-heading" className="scroll-mt-24 p-5 sm:p-7">
    <h2 id="api-keys-heading" className="flex items-center gap-2 text-xl font-bold"><KeyRound size={20} />API Keys For Automation</h2>
    <p className="mt-2 text-sm leading-6 text-slate-600">Let a tool like n8n post, reply, like and use communities as you. Everything it does appears under your username and follows the same community rules as the website. Treat a key like a password and revoke it if it leaks.</p>
    {demoMode ? <p className="mt-4 text-sm text-slate-500">Sign in with a real account to create API keys.</p> : <>
      {created && <div role="status" className="mt-5 rounded-lg border border-amber-300 bg-amber-50 p-4">
        <p className="text-sm font-bold text-amber-900">Copy your new key now. It will not be shown again.</p>
        <code aria-label="New API key" data-testid="new-api-key" className="mt-3 block select-all break-all rounded-md bg-white px-3 py-2 font-mono text-sm text-slate-900 ring-1 ring-amber-200">{created.token}</code>
        <div className="mt-3 flex flex-wrap gap-3"><button type="button" onClick={() => void copy()} className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-bold text-white hover:bg-blue-800">{copied ? 'Copied' : 'Copy Key'}</button><button type="button" className={control} onClick={() => { setCreated(null); setCopied(false); }}>I Saved It</button></div>
      </div>}
      {keys && keys.length < MAX_API_KEYS && <form onSubmit={event => void create(event)} className="mt-5 flex flex-wrap items-end gap-3">
        <label className="min-w-56 flex-1 text-sm font-semibold">Key name<input value={label} maxLength={60} disabled={busy} placeholder="e.g. n8n weekly H-1B updates" onChange={event => { setLabel(event.target.value); setError(''); }} className="mt-2 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100" /></label>
        <button type="submit" disabled={busy || !label.trim()} className="rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-bold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-50">{busy ? 'Please Wait…' : 'Create API Key'}</button>
      </form>}
      {keys && keys.length >= MAX_API_KEYS && <p className="mt-4 text-sm text-slate-600">You have {MAX_API_KEYS} keys, the most allowed. Revoke one to create another.</p>}
      {message && <p role="status" className="mt-3 text-sm text-emerald-700">{message}</p>}
      {error && <div role="alert" className="mt-3"><p className="text-sm text-rose-700">{error}</p>{!missing && <button type="button" className="mt-2 text-sm font-semibold text-blue-700 underline" onClick={() => { setError(''); setRevision(n => n + 1); }}>Reload Keys</button>}</div>}
      {!keys && !error && <p role="status" className="mt-4 text-sm text-slate-500">Loading your keys…</p>}
      {keys && <div className="mt-6"><h3 className="text-sm font-semibold text-slate-500">Your API keys</h3>{!keys.length ? <p className="mt-2 text-sm text-slate-500">No API keys yet.</p> : <ul className="mt-2 divide-y divide-slate-100 rounded-lg border border-slate-200">{keys.map(key => <li key={key.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
        <div className="min-w-0"><p className="font-semibold">{key.label}</p><p className="mt-1 text-xs text-slate-500"><code>{key.prefix}…</code> · Created {when(key.created_at)} · {key.last_used_at ? `Last used ${when(key.last_used_at)}` : 'Never used'}</p></div>
        <div className="flex gap-2"><button type="button" disabled={busy} aria-label={confirming === key.id ? `Confirm revoking ${key.label}` : `Revoke ${key.label}`} onClick={() => void revoke(key)} className={`${control} ${confirming === key.id ? 'border-rose-300 text-rose-700' : ''}`}>{confirming === key.id ? 'Confirm Revoke' : 'Revoke'}</button>
          {confirming === key.id && <button type="button" className={control} onClick={() => setConfirming(null)}>Cancel</button>}</div>
      </li>)}</ul>}</div>}
      <details className="mt-6 rounded-lg bg-slate-50 p-4 text-sm text-slate-700">
        <summary className="cursor-pointer font-semibold">How to use a key</summary>
        <p className="mt-3">Send <code>Authorization: Bearer vtk_…</code> and <code>Content-Type: application/json</code>. In n8n, add a Header Auth credential and use the HTTP Request node.</p>
        <ul className="mt-3 space-y-1 break-all font-mono text-xs">
          <li>GET {origin}/api/v1/me</li>
          <li>POST {origin}/api/v1/posts {'{"title","body","visa_type"}'}</li>
          <li>POST {origin}/api/v1/posts/&lt;post id&gt;/replies {'{"body"}'}</li>
          <li>POST {origin}/api/v1/posts/&lt;post id&gt;/vote {'{"value":1}'}</li>
          <li>POST {origin}/api/v1/replies/&lt;reply id&gt;/vote {'{"value":1}'}</li>
          <li>GET {origin}/api/v1/communities?q=h1b</li>
          <li>POST {origin}/api/v1/communities {'{"slug","name","description"}'}</li>
          <li>POST {origin}/api/v1/communities/&lt;community id&gt;/join</li>
          <li>POST {origin}/api/v1/communities/&lt;community id&gt;/posts {'{"title","body"}'}</li>
        </ul>
        <p className="mt-3">The post id is the last part of a post&apos;s address, for example <code>/questions/&lt;post id&gt;</code>. Add an <code>Idempotency-Key</code> header so retries never post twice.</p>
      </details>
    </>}
  </section>;
}
