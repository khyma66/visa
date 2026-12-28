import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// Execute the real TSX event handlers with deterministic hooks and fake network
// boundaries. These are component interaction tests, not a hosted browser test.
const require = createRequire(import.meta.url);
const dataUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const realModule = (name) => pathToFileURL(require.resolve(name)).href;
const hooks = dataUrl(`
  export const createContext = value => ({Provider: 'test-context', value});
  export const useContext = context => context.value;
  export const lazy = loader => { const panel = () => null; panel.testPanel = true; return panel; };
  export const Suspense = 'test-suspense';
  export function useState(value) { return globalThis.__authHarness.useState(value); }
  export function useRef(value) { return globalThis.__authHarness.useRef(value); }
  export function useEffect(fn, deps) { return globalThis.__authHarness.useEffect(fn, deps); }
  export function useMemo(fn, deps) { return globalThis.__authHarness.useMemo(fn, deps); }
  export function useCallback(fn, deps) { return useMemo(() => fn, deps); }
`);
const jsx = realModule('react/jsx-runtime');
const links = dataUrl(`import {jsx} from ${JSON.stringify(jsx)}; export default function Link(props){ return jsx('a',props); }`);
const navigation = dataUrl(`
  export function useRouter(){return globalThis.__authHarness.router;}
  export function usePathname(){return globalThis.__authHarness.pathname ?? '/questions/example';}
  export function useSearchParams(){return new URLSearchParams(globalThis.__authHarness.search);}
  export function useParams(){return globalThis.__authHarness.params;}
`);
const auth = dataUrl('export function useAuth(){return globalThis.__authHarness.auth;}');
const dependencies = {
  './OwnerAccessProvider': dataUrl('export const useOwnerAccess=()=>({status:"denied",retry:()=>{}});'),
  './AdminNavigation': dataUrl('export const AdminNavigation=()=>null;'),
  './PrivateContactPhone': dataUrl('export const PrivateContactPhone=()=>null;'),
  './NotificationLinks': dataUrl('export const NotificationLinks=()=>null;'),
  './NotificationSettings': dataUrl('export const NotificationSettings=()=>null;'),
  './AccountApiKeys': dataUrl('export const AccountApiKeys=()=>null;'),
  './TurnstileCheck': dataUrl('export function TurnstileCheck(){return null;}'),
  'react/jsx-runtime': jsx, react: hooks, 'next/link': links, 'next/navigation': navigation,
  './AuthProvider': auth, '@/components/AuthProvider': auth,
  './Avatar': dataUrl('export function Avatar(){return null;}'),
  './RelatedQuestions': dataUrl('export function RelatedQuestions(){return null;}'),
  './QuestionCard': dataUrl(`import {jsx} from ${JSON.stringify(jsx)}; export function QuestionCard({question}){return jsx('article',{'data-question-id':question.id,children:question.title});}`),
  '@/lib/realtime': dataUrl('export function subscribeLive(){return ()=>{};}'),
};

async function compile(path, overrides = {}) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  const imports = { ...dependencies, ...overrides };
  const output = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText.replace(/(from\s+)(['"])([^'"]+)\2/g, (match, prefix, _quote, name) => {
    if (name === 'lucide-react') {
      const declaration = source.match(/import\s*\{([^}]+)\}\s*from\s*['"]lucide-react['"]/);
      assert(declaration, 'Expected named lucide imports');
      return prefix + JSON.stringify(dataUrl(`function Icon(){return null;} export {${declaration[1].split(',').map((n) => `Icon as ${n.trim()}`).join(',')}};`));
    }
    assert(imports[name], `Unmapped dependency ${name} in ${path}`);
    return prefix + JSON.stringify(imports[name]);
  });
  return dataUrl(output);
}

class Harness {
  slots = []; index = 0; effects = []; dirty = true; pushes = []; search = ''; params = {};
  auth = { user: { id: 'member-a' }, profile: { username: 'fixture_member' }, loading: false, demoMode: false };
  calls = []; handlers = {}; cleanups = [];
  useState(initial) {
    const id = this.index++;
    if (!(id in this.slots)) this.slots[id] = typeof initial === 'function' ? initial() : initial;
    return [this.slots[id], (next) => { this.slots[id] = typeof next === 'function' ? next(this.slots[id]) : next; this.dirty = true; }];
  }
  useRef(initial) {
    const id = this.index++;
    return this.slots[id] ??= { current: initial };
  }
  useMemo(fn, deps) {
    const id = this.index++;
    if (!this.slots[id] || !same(this.slots[id].deps, deps)) this.slots[id] = { deps, value: fn() };
    return this.slots[id].value;
  }
  useEffect(fn, deps) {
    const id = this.index++;
    if (!this.slots[id] || !same(this.slots[id].deps, deps)) {
      this.slots[id]?.cleanup?.();
      const slot = this.slots[id] = { deps };
      this.effects.push(() => { slot.cleanup = fn(); });
    }
  }
  render(component = this.component, props = this.props) {
    this.component = component; this.props = props; this.index = 0; this.dirty = false;
    globalThis.__authHarness = this;
    this.tree = component(props);
    return this.tree;
  }
  async settle() {
    for (let i = 0; i < 10; i++) {
      for (const effect of this.effects.splice(0)) effect();
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (!this.dirty && !this.effects.length) return;
      this.render();
    }
    assert.fail('Component did not settle');
  }
  close() { for (const slot of this.slots) slot?.cleanup?.(); delete globalThis.__authHarness; delete globalThis.window; }
  async invoke(name, args) { this.calls.push({ name, args }); return this.handlers[name]?.(...args); }
}
function same(a, b) { return a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i])); }
function nodes(node) {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== 'object') return [];
  return [node, ...nodes(node.props?.children)];
}
function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node !== 'object') return String(node);
  return textOf(node.props?.children);
}
function byText(h, type, text) {
  const matches = nodes(h.tree).filter((node) => node.type === type && textOf(node).includes(text));
  assert.equal(matches.length, 1, `Expected one ${type} containing ${text}, found ${matches.length}`);
  return matches[0];
}
function field(h, labelText) {
  const labels = nodes(h.tree).filter((node) => node.type === 'label' && textOf(node).includes(labelText));
  assert.equal(labels.length, 1, `Expected one field label containing ${labelText}`);
  const input = nodes(labels[0]).find((node) => ['input', 'textarea', 'select'].includes(node.type));
  assert(input, `Expected input for ${labelText}`);
  return input;
}
function change(h, labelText, value) { field(h, labelText).props.onChange({ target: { value } }); h.render(); }
const event = () => ({ preventDefault() {} });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

test('owner navigation fails closed, ignores stale identity checks and preserves drafts during revalidation', async () => {
  const {OwnerAccessProvider} = await import(await compile('../src/components/OwnerAccessProvider.tsx', {
    '@/lib/feedback': dataUrl('export const isFeedbackOwner=()=>globalThis.__authHarness.invoke("owner",[]);'),
  }));
  const h=new Harness();
  const doc=new EventTarget();doc.visibilityState='visible';
  const previousDocument=globalThis.document;globalThis.document=doc;
  let pending=deferred();h.handlers.owner=()=>pending.promise;
  try {
    h.render(OwnerAccessProvider,{children:'private dashboard'});await h.settle();
    assert.equal(h.tree.props.value.status,'checking');
    const stale=pending;pending=deferred();h.auth={...h.auth,user:{id:'member-b'}};
    h.render();await h.settle();stale.resolve(true);await h.settle();
    assert.equal(h.tree.props.value.status,'checking');
    pending.resolve(false);await h.settle();assert.equal(h.tree.props.value.status,'denied');
    pending=deferred();h.tree.props.value.retry();h.render();await h.settle();
    pending.resolve(true);await h.settle();assert.equal(h.tree.props.value.status,'owner');
    pending=deferred();doc.dispatchEvent(new Event('visibilitychange'));h.render();await h.settle();
    assert.equal(h.tree.props.value.status,'owner');
    pending.reject(new Error('offline'));await h.settle();assert.equal(h.tree.props.value.status,'error');
    h.auth={...h.auth,user:null};h.render();assert.equal(h.tree.props.value.status,'denied');
  } finally {h.close();if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;}
});

dependencies['@/lib/auth-flow'] = await compile('../src/lib/auth-flow.ts');
test('unified workspace mounts one selected panel only after owner authorization', async () => {
  const {AdminWorkspace}=await import(await compile('../src/components/AdminWorkspace.tsx', {
    '@/lib/admin-navigation': await compile('../src/lib/admin-navigation.ts'),
    './OwnerAccessProvider': dataUrl('export const useOwnerAccess=()=>globalThis.__authHarness.access;'),
  }));
  const h=new Harness();h.search='section=members';
  try {
    for(const status of ['checking','denied','error']) {
      h.access={status,retry:()=>{}};h.render(AdminWorkspace,{});
      assert.equal(nodes(h.tree).filter(node=>node.type?.testPanel).length,0);
      assert.equal(nodes(h.tree).filter(node=>node.props?.['aria-label']==='Admin sections').length,0);
    }
    h.access={status:'owner',retry:()=>{}};h.render();
    assert.equal(nodes(h.tree).filter(node=>node.type?.testPanel).length,1);
    const tabs=nodes(h.tree).filter(node=>node.props?.href?.startsWith('/admin?section='));
    assert.equal(tabs.length,7);
    assert(tabs.some(node=>node.props.href==='/admin?section=capacity'));
    assert.equal(tabs.find(node=>node.props['aria-current']==='page').props.href,'/admin?section=members');
    h.search='section=unknown';h.render();
    assert.equal(nodes(h.tree).find(node=>node.props?.['aria-current']==='page').props.href,'/admin?section=analytics');
    h.auth={...h.auth,user:null};h.access={status:'denied'};h.render();
    assert.equal(nodes(h.tree).filter(node=>node.type?.testPanel).length,0);
    assert.match(textOf(h.tree),/Sign in as owner/);
  } finally {h.close();}
});
dependencies['@/lib/supabase/client'] = dataUrl('export function getAuthMethods(...args){return globalThis.__authHarness.invoke("getAuthMethods", args);} export function getSupabase(){return {auth:Object.fromEntries(["initialize","getUser","updateUser","resetPasswordForEmail"].map(name=>[name,(...args)=>globalThis.__authHarness.invoke(name,args)]))};}');
const { AuthForm } = await import(await compile('../src/components/AuthForm.tsx'));
const { PrivateContactPhone } = await import(await compile('../src/components/PrivateContactPhone.tsx', {
  '@/lib/supabase/client': dataUrl('export const getSupabase=()=>({auth:{getUser:(...args)=>globalThis.__authHarness.invoke("getUser",args),updateUser:(...args)=>globalThis.__authHarness.invoke("updateUser",args)}});'),
}));
const { PasswordRecovery } = await import(await compile('../src/components/PasswordRecovery.tsx'));
dependencies['./FeedbackLauncher'] = dataUrl('export const FeedbackLauncher=()=>null,OwnerFeedbackLink=()=>null;');
dependencies['@/lib/post-categories'] = await compile('../src/lib/post-categories.ts');
dependencies['./CommunityNavigation'] = await compile('../src/components/CommunityNavigation.tsx');
const { CommunityNavigation } = await import(dependencies['./CommunityNavigation']);
const { SiteHeader } = await import(await compile('../src/components/SiteHeader.tsx'));
function setup({ loading = false, user = null, search = '', signup = false } = {}) {
  const h = new Harness();
  h.auth = { user, loading, profile: null, demoMode: false };
  for (const method of ['requestCode', 'verifyCode', 'login', 'register', 'signInWithProvider']) h.auth[method] = (...args) => h.invoke(method, args);
  h.handlers.getAuthMethods = async () => ({ google: true });
  h.handlers.initialize = async () => ({ error: null });
  h.router = {replace: url => h.replacements.push(url)};
  h.replacements = []; h.cleanUrls = []; h.timers = new Map(); h.reloads = 0;
  let timerId = 0;
  globalThis.window = {
    location: { origin: 'https://visathreads.example', search, hash: '', replace: url => h.replacements.push(url), reload: () => h.reloads++ },
    history: { replaceState: (_state, _title, url) => h.cleanUrls.push(url) },
    setTimeout: (fn, ms) => { h.timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: id => h.timers.delete(id),
  };
  h.render(AuthForm, { signup });
  return h;
}

test('profile contact editor loads, validates, saves and clears only private contact metadata', async () => {
  const h = new Harness();
  let user = { id: 'member', user_metadata: { contact_phone: '+15551234567' } };
  h.handlers.getUser = async () => ({ data: { user }, error: null });
  h.handlers.updateUser = async ({ data }) => { user = { ...user, user_metadata: { ...user.user_metadata, ...data } }; return { data: { user }, error: null }; };
  try {
    h.render(PrivateContactPhone, { userId: 'member', demoMode: false }); await h.settle();
    const input = () => nodes(h.tree).find(n => n.type === 'input');
    const submit = async value => { input().props.onChange({ target: { value } }); h.render(); nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle(); };
    assert.equal(input().props.value, '+15551234567');
    await submit('invalid'); assert.equal(h.calls.filter(c => c.name === 'updateUser').length, 0);
    await submit('+44 7700 900123'); assert.match(textOf(h.tree), /Phone number saved/);
    assert.deepEqual(h.calls.find(c => c.name === 'updateUser').args[0], { data: { contact_phone: '+447700900123' } });
    await submit(''); assert.match(textOf(h.tree), /Phone number removed/);
    assert.equal(user.user_metadata.contact_phone, null);
  } finally { h.close(); }
});

test('header uses one login and signup entry point before authentication', async () => {
  const h = setup();
  try {
    h.render(SiteHeader);
    const link = byText(h, 'a', 'Login/SignUp');
    assert.equal(link.props.href, '/login#sign-in');
    assert.equal(link.props.onClick, undefined);
    const nav = nodes(h.tree).find(node => node.type === 'nav' && node.props['aria-label'] === 'Account access');
    assert(nav);
    assert(nodes(nav).includes(link));
    assert.equal(nodes(nav).filter(node => node.type === 'a').length, 1);
    assert.match(link.props.className, /header-auth-button/);
  } finally { h.close(); }
});

test('top-right account entry point stays a single green button', async () => {
  const css = await readFile(new URL('../src/styles/globals.css', import.meta.url), 'utf8');
  assert.match(css, /\.header-auth-button \{[^}]*background: #0f766e;/);
  assert.match(css, /\.header-auth-button:hover \{ background: #115e59;/);
  assert.doesNotMatch(css, /\.header-signin|\.header-signup/);
});

test('header search is a bounded native GET form, and mobile menu has an accessible label', () => {
  const h = setup();
  try {
    h.render(SiteHeader);
    const form = nodes(h.tree).find(n => n.type === 'form' && n.props.role === 'search');
    assert.equal(form.props.action, '/us/en');
    assert.equal(form.props.method, 'get');
    const input = nodes(form).find(n => n.type === 'input');
    assert.equal(input.props.name, 'q');
    assert.equal(input.props.maxLength, 200);
    assert(nodes(h.tree).some(n => n.type === 'summary' && n.props['aria-label'] === 'Open navigation'));
  } finally { h.close(); }
});

test('shared navigation retains working community, feed, tags and messaging destinations', () => {
  const h = setup();
  try {
    h.render(CommunityNavigation, {});
    const hrefs = nodes(h.tree).map(n => n.props?.href).filter(Boolean);
    for (const href of ['/us/en', '/us/en?sort=score', '/us/en/explore', '/us/en/news', '/us/en/tags', '/us/en/experiences', '/messages', '/my-communities']) {
      assert(hrefs.includes(href), `Missing navigation to ${href}`);
    }
    assert(!hrefs.includes('/communities/new'), 'Create lives only inside the Community tab');
    assert.equal(nodes(h.tree).find(n => n.type === 'nav').props['aria-label'], 'Main navigation');
    h.render(CommunityNavigation, { mobile: true });
    assert.equal(nodes(h.tree).find(n => n.type === 'nav').props['aria-label'], 'Mobile navigation');
  } finally { h.close(); }
});

test('mobile navigation retains post creation without chatbot actions', () => {
  const previousOrigin = process.env.NEXT_PUBLIC_SITE_URL;
  const h = setup();
  try {
    for (const [origin, assistant] of [['https://visathreads.com', false], ['https://visa-central.com', false]]) {
      process.env.NEXT_PUBLIC_SITE_URL = origin;
      let navigated = false;
      h.render(CommunityNavigation, { mobile: true, onNavigate: () => { navigated = true; } });
      const links = nodes(h.tree).filter(node => node.props?.href);
      const ask = links.find(node => new URL(node.props.href, 'https://visathreads.com').searchParams.get('next') === '/ask');
      assert(!links.some(node => node.props.href === '/countries'), 'Visa Destinations is removed from community navigation');
      assert(ask, 'Signed-out mobile users can reach sign-in and return to the post composer');
      ask.props.onClick();
      assert(navigated, 'Selecting the composer closes the mobile menu');
      assert.equal(links.some(node => node.props.href === '/assistant'), assistant);
    }
  } finally {
    if (previousOrigin === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = previousOrigin;
    h.close();
  }
});

test('Popular selection reflects URL sort and mobile Escape restores the navigation trigger', () => {
  const h = setup();
  try {
    h.pathname = '/'; h.search = '?sort=score';
    h.render(CommunityNavigation, {});
    let selected = nodes(h.tree).filter(n => n.props?.['aria-current'] === 'page');
    assert.equal(selected.length, 1);
    assert.equal(selected[0].props.href, '/us/en?sort=score');
    h.search = ''; h.render();
    selected = nodes(h.tree).filter(n => n.props?.['aria-current'] === 'page');
    assert.equal(selected[0].props.href, '/us/en');
  } finally { h.close(); }
  const header = setup();
  try {
    header.slots = []; header.effects = [];
    header.render(SiteHeader);
    const menu = nodes(header.tree).find(n => n.type === 'details');
    let focused = false;
    menu.props.ref.current = { open: true, querySelector: () => ({ focus: () => { focused = true; } }) };
    menu.props.onKeyDown({ key: 'Escape' });
    assert.equal(menu.props.ref.current.open, false);
    assert.equal(focused, true);
  } finally { header.close(); }
});

test('initial session loading still renders Google and email before the introduction', async () => {
  const h = setup({ loading: true });
  try {
    assert.equal(nodes(h.tree).find(n => n.type === 'section').props.id, 'sign-in');
    assert.equal(byText(h, 'button', 'Continue with Google').props.disabled, true);
    assert.equal(field(h, 'Email Address').props.disabled, true);
    await h.settle();
    assert.equal(h.calls.filter(c => c.name === 'requestCode').length, 0);
    byText(h, 'button', 'Continue with Google').props.onClick();
    assert.equal(h.calls.filter(c => c.name === 'signInWithProvider').length, 0);
    const delayed = [...h.timers.values()].find(t => t.ms === 8000);
    assert(delayed); delayed.fn(); h.render();
    byText(h, 'button', 'Reload sign-in').props.onClick();
    assert.equal(h.reloads, 1);
    h.auth.loading = false; h.render(); await h.settle();
    assert.equal(byText(h, 'button', 'Continue with Google').props.disabled, false);
    assert.equal(field(h, 'Email Address').props.disabled, false);
    assert(!textOf(h.tree).includes('longer than expected'));
  } finally { h.close(); }
});

test('failed provider settings leave email usable and Retry recovers Google', async () => {
  const h = setup();
  h.handlers.getAuthMethods = async () => { throw new Error('private provider response'); };
  try {
    await h.settle();
    assert.equal(byText(h, 'button', 'Continue with Google').props.disabled, true);
    assert.equal(field(h, 'Email Address').props.disabled, false);
    assert(!textOf(h.tree).includes('private provider'));
    h.handlers.getAuthMethods = async () => ({ google: true });
    byText(h, 'button', 'Retry').props.onClick(); h.render(); await h.settle();
    assert.equal(byText(h, 'button', 'Continue with Google').props.disabled, false);
  } finally { h.close(); }
});

test('Google receives the safe callback and repeated clicks start only one flow', async () => {
  const h = setup({ search: '?next=%2Fmessages' });
  const pending = deferred(); h.handlers.signInWithProvider = () => pending.promise;
  try {
    await h.settle();
    const click = byText(h, 'button', 'Continue with Google').props.onClick;
    click(); click();
    const calls = h.calls.filter(c => c.name === 'signInWithProvider');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], 'google');
    const callback = new URL(calls[0].args[2]);
    assert.equal(callback.origin, 'https://visathreads.example');
    assert.equal(callback.pathname, '/login');
    assert.equal(callback.searchParams.get('next'), '/messages');
    pending.reject(new Error('Supabase private provider error')); await h.settle();
    assert(textOf(h.tree).includes('We couldn’t complete sign-in'));
    assert(!textOf(h.tree).includes('Supabase'));
  } finally { h.close(); }
});

test('email code flow shows VisaThreads and retains its return destination', async () => {
  const h = setup({ search: '?next=%2Fmy-communities' });
  try {
    await h.settle(); byText(h, 'button', 'Use an email code instead').props.onClick(); h.render(); change(h, 'Email Address', 'fixture@example.invalid');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    const call = h.calls.find(c => c.name === 'requestCode');
    assert.equal(new URL(call.args[1]).searchParams.get('next'), '/my-communities');
    assert(textOf(h.tree).includes('VisaThreads sign-in email'));
    assert(field(h, 'Sign-in code'));
    assert.equal(byText(h, 'button', 'Resend code').props.disabled,false);
    const pending=deferred();h.handlers.requestCode=()=>pending.promise;
    const resend=byText(h,'button','Resend code').props.onClick;
    resend();resend();await h.settle();
    assert.equal(h.calls.filter(c=>c.name==='requestCode').length,2,'Only one resend is allowed while its request is pending');
    assert(byText(h,'button','Resend code').props.disabled);
    pending.resolve();await h.settle();
    assert.equal(byText(h,'button','Resend code').props.disabled,false,'No timed wait after a completed request');
    assert.doesNotMatch(textOf(h.tree),/Resend in|Try again in/);
  } finally { h.close(); }
});

test('signup and login are visible before provider actions and keep only safe return destinations', async () => {
  for (const signup of [false, true]) {
    const h = setup({ signup, search: '?next=%2Fmessages&email=do-not-forward%40example.invalid' });
    try {
      await h.settle();
      const all = nodes(h.tree);
      const nav = all.find(n => n.type === 'nav' && n.props['aria-label'] === 'Account access');
      assert(nav);
      assert(all.indexOf(nav) < all.indexOf(byText(h, 'button', 'Continue with Google')));
      const links = nodes(nav).filter(n => n.type === 'a');
      assert.equal(links.length, 2);
      assert.deepEqual(links.map(link => link.props.href), ['/login?next=%2Fmessages#sign-in', '/signup?next=%2Fmessages#sign-in']);
      assert.equal(links[signup ? 1 : 0].props['aria-current'], 'page');
      assert.equal(links[signup ? 0 : 1].props['aria-current'], undefined);
      assert(links.every(link => link.props.className.includes('focus-visible:ring-2')), 'Account tabs retain a keyboard-visible focus state');
      assert.match(links[signup ? 1 : 0].props.className, /ring-teal-200/, 'The selected tab keeps a persistent visual indicator');
      assert.match(links[signup ? 1 : 0].props.className, /hover:bg-white/, 'Hovering the selected tab preserves its state');
      assert.match(links[signup ? 0 : 1].props.className, /hover:bg-teal-100/, 'Hovering the alternate tab cannot mimic selection');
      assert(links.every(link => !link.props.href.includes('email=')), 'Only the sanitized return destination is forwarded');
    } finally { h.close(); }
  }
  const unsafe = setup({ search: '?next=%2F%2Fevil.invalid' });
  try {
    await unsafe.settle();
    assert.equal(byText(unsafe, 'a', 'Sign Up').props.href, '/signup#sign-in');
  } finally { unsafe.close(); }
});

test('a first-time sign-in request failure stays at email and offers account creation, not a code error', async () => {
  const h = setup();
  h.handlers.requestCode = async () => { throw { code: 'user_not_found', message: 'provider secret response' }; };
  try {
    await h.settle(); byText(h, 'button', 'Use an email code instead').props.onClick(); h.render(); change(h, 'Email Address', 'new@example.invalid');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(h.calls.find(c => c.name === 'requestCode').args[2], false);
    assert(field(h, 'Email Address'));
    assert.equal(nodes(h.tree).filter(n => n.type === 'input' && n.props.name === 'code').length, 0);
    const alert = byText(h, 'p', 'We couldn’t send a sign-in code');
    assert.equal(alert.props.role, 'alert');
    assert.match(textOf(alert), /Choose Sign Up/);
    assert.doesNotMatch(textOf(alert), /invalid|expired|not found|secret response/i);
    assert.equal(h.calls.filter(c => c.name === 'verifyCode').length, 0);
    assert.deepEqual(h.replacements, []);
  } finally { h.close(); }
});

test('Supabase otp_disabled for a first-time login offers signup without claiming OTP is unavailable', async () => {
  const h = setup();
  h.handlers.requestCode = async () => { throw { code: 'otp_disabled', message: 'Signups not allowed for otp' }; };
  try {
    await h.settle(); byText(h, 'button', 'Use an email code instead').props.onClick(); h.render(); change(h, 'Email Address', 'new@example.invalid');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(h.calls.find(c => c.name === 'requestCode').args[2], false);
    assert(field(h, 'Email Address'));
    assert.equal(nodes(h.tree).filter(n => n.type === 'input' && n.props.name === 'code').length, 0);
    const alert = nodes(h.tree).find(n => n.props?.role === 'alert');
    assert.match(textOf(alert), /couldn’t send a sign-in code/);
    assert.match(textOf(alert), /Choose Sign Up/);
    assert.doesNotMatch(textOf(alert), /invalid|expired|not available|disabled|not found|does not exist|Signups not allowed/i);
    assert.equal(h.calls.filter(c => c.name === 'verifyCode').length, 0);
    assert.deepEqual(h.replacements, []);
  } finally { h.close(); }
});

test('signup-disabled and delivery failures never claim password registration succeeded', async () => {
  for (const [code, expected] of [['signup_disabled', /New account registration is not available/], ['email_address_not_authorized', /Email delivery is not available/]]) {
    const h = setup({ signup: true });
    h.handlers.register = async () => { throw { code }; };
    try {
      await h.settle(); change(h, 'First Name', 'Ada'); change(h, 'Last Name', 'Lovelace'); change(h, 'Email Address', 'new@example.invalid'); change(h, 'Password', 'correct-horse-battery-staple'); change(h, 'Confirm password', 'correct-horse-battery-staple');
      nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
      assert.equal(h.calls.find(c => c.name === 'register').args[1], 'correct-horse-battery-staple');
      assert(field(h, 'First Name'));
      assert.match(textOf(h.tree), expected);
      assert.equal(nodes(h.tree).filter(n => n.type === 'input' && n.props.name === 'code').length, 0);
      assert.deepEqual(h.replacements, []);
    } finally { h.close(); }
  }
});

test('email signup requires matching passwords and handles confirmed versus pending sessions', async () => {
  for (const signedIn of [false, true]) {
    const h = setup({ signup: true, search: '?next=%2Fask' });
    h.handlers.register = async () => signedIn;
    try {
      await h.settle();
      change(h, 'First Name', 'Ada'); change(h, 'Last Name', 'Lovelace');
      change(h, 'Email Address', 'ada@example.invalid');
      change(h, 'Password', 'correct-horse-battery-staple');
      change(h, 'Confirm password', 'different-password');
      nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
      assert.equal(h.calls.filter(c => c.name === 'register').length, 0);
      assert.match(textOf(h.tree), /Passwords do not match/);
      change(h, 'Confirm password', 'correct-horse-battery-staple');
      nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
      const call = h.calls.find(c => c.name === 'register');
      assert.deepEqual(call.args.slice(0, 2), ['ada@example.invalid', 'correct-horse-battery-staple']);
      assert.equal(new URL(call.args[2]).searchParams.get('next'), '/ask');
      assert.deepEqual(call.args[3], { firstName: 'Ada', lastName: 'Lovelace' });
      assert.equal(h.calls.filter(c => c.name === 'requestCode').length, 0);
      assert.equal(h.slots[3], '');
      if (signedIn) assert.deepEqual(h.replacements, ['/ask']);
      else {
        assert.match(textOf(h.tree), /confirmation email/);
        assert(field(h, 'Confirmation code'));
        assert.deepEqual(h.replacements, []);
        change(h, 'Confirmation code', '123456');
        nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
        assert.deepEqual(h.calls.find(c => c.name === 'verifyCode').args.slice(0, 2), ['ada@example.invalid', '123456']);
        assert.deepEqual(h.replacements, ['/ask']);
      }
    } finally { h.close(); }
  }
});

test('signup validates optional phone before sending a request and passes it only when supplied', async () => {
  const h = setup({ signup: true });
  h.handlers.register = async () => false;
  try {
    await h.settle();
    change(h, 'First Name', 'Ada'); change(h, 'Last Name', 'Lovelace');
    change(h, 'Email Address', 'ada@example.invalid');
    change(h, 'Password', 'correct-horse-battery-staple');
    change(h, 'Confirm password', 'correct-horse-battery-staple');
    change(h, 'Phone number', '5551234567');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(h.calls.filter(c => c.name === 'register').length, 0);
    assert.match(textOf(h.tree), /country code/);
    change(h, 'Phone number', '+1 555 123 4567');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.deepEqual(h.calls.find(c => c.name === 'register').args[3], { firstName: 'Ada', lastName: 'Lovelace', contactPhone: '+1 555 123 4567' });
  } finally { h.close(); }
});

test('verification failures mention the code rather than a password and retain the code form', async () => {
  const h = setup();
  h.handlers.verifyCode = async () => { throw { code: 'invalid_credentials' }; };
  try {
    await h.settle(); byText(h, 'button', 'Use an email code instead').props.onClick(); h.render(); change(h, 'Email Address', 'member@example.invalid');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.match(textOf(h.tree), /If this email has an account/);
    change(h, 'Sign-in code', '123456');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    const alert = nodes(h.tree).find(n => n.props?.role === 'alert');
    assert.match(textOf(alert), /couldn’t verify that code/);
    assert.doesNotMatch(textOf(alert), /password|not found/);
    assert(field(h, 'Sign-in code'));
    assert.deepEqual(h.replacements, []);
  } finally { h.close(); }
});

test('password is the default and provider failure does not block it', async () => {
  const h = setup();
  h.handlers.getAuthMethods = async () => { throw new Error('offline'); };
  try {
    await h.settle();
    change(h, 'Email Address', 'fixture@example.invalid'); change(h, 'Password', 'fixture-only-password');
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(h.calls.filter(c => c.name === 'login').length, 1);
    assert.equal(field(h, 'Password').props.value, '');
  } finally { h.close(); }
});

test('a manual login visit retains explicit account choice', async () => {
  const h = setup({ loading: true, user: { id: 'fixture-user' }, search: '?next=%2Fmessages' });
  try { await h.settle(); assert.deepEqual(h.replacements, []); assert(textOf(h.tree).includes('Use a different account')); }
  finally { h.close(); }
});

test('authenticated redirects reject offsite return paths', async () => {
  const h = setup({ user: { id: 'fixture-user' }, search: '?auth=callback&next=%2F%2Fevil.invalid' });
  try { await h.settle(); assert.deepEqual(h.replacements, ['/']); }
  finally { h.close(); }
});

test('signup does not force a password for a verified account', async () => {
  const h = setup({ signup: true, user: { id: 'fixture-user' } });
  try { await h.settle(); assert.deepEqual(h.replacements, []); assert(textOf(h.tree).includes('Continue to VisaThreads')); }
  finally { h.close(); }
});

test('cancelled callbacks remove provider error details and preserve a safe retry', async () => {
  const h = setup({ search: '?auth=callback&error=provider_error&error_description=Supabase-details&next=%2Fmessages' });
  try {
    await h.settle();
    assert.deepEqual(h.cleanUrls, ['/login?next=%2Fmessages#sign-in']);
    assert(textOf(h.tree).includes('Sign-in wasn’t completed'));
    assert(!textOf(h.tree).includes('Supabase'));
  } finally { h.close(); }
});

test('configured security check blocks unsolved attempts and resets after email success or password failure', async () => {
  const previous = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = 'public-fixture';
  const h = setup();
  const challenge = () => nodes(h.tree).find(n => n.type?.name === 'TurnstileCheck');
  try {
    await h.settle(); byText(h, 'button', 'Use an email code instead').props.onClick(); h.render(); change(h, 'Email Address', 'fixture@example.invalid');
    assert(challenge());
    assert(byText(h, 'button', 'Send verification code').props.disabled);
    // Submitting directly also fails; disabled presentation is not the guard.
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(h.calls.filter(c => c.name === 'requestCode').length, 0);
    challenge().props.onToken('single-use-email-token'); h.render();
    const initialReset = challenge().props.resetKey;
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(h.calls.find(c => c.name === 'requestCode').args[4], 'single-use-email-token');
    assert.equal(challenge().props.resetKey, initialReset + 1);
    assert(byText(h, 'button', 'Verify & continue').props.disabled);
    // The old token is not reused by verification; a new challenge is passed on.
    change(h, 'Sign-in code', '123456'); challenge().props.onToken('single-use-verify-token'); h.render();
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(h.calls.find(c => c.name === 'verifyCode').args[2], 'single-use-verify-token');
  } finally { h.close(); }
  const password = setup();
  try {
    await password.settle();
    change(password, 'Email Address', 'fixture@example.invalid'); change(password, 'Password', 'fixture-password');
    nodes(password.tree).find(n => n.type?.name === 'TurnstileCheck').props.onToken('single-use-password-token'); password.render();
    password.handlers.login = async () => { throw { code: 'captcha_failed', message: 'private provider details' }; };
    nodes(password.tree).find(n => n.type === 'form').props.onSubmit(event()); await password.settle();
    assert.equal(password.calls.find(c => c.name === 'login').args[2], 'single-use-password-token');
    assert(byText(password, 'button', 'Log In').props.disabled);
    assert.match(textOf(password.tree), /Complete the security check/);
    assert(!textOf(password.tree).includes('private provider details'));
  } finally { password.close(); if (previous === undefined) delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY; else process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = previous; }
});


test('password recovery passes and clears the CAPTCHA token, while disabled configuration stays unchanged', async () => {
  const previous = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = 'public-fixture';
  const h = setup();
  try {
    h.slots=[];h.effects=[];h.render(PasswordRecovery,{});await h.settle();
    h.handlers.resetPasswordForEmail = async () => ({error:{code:'captcha_failed'}});
    change(h,'Account email','member@example.invalid');
    assert(byText(h,'button','Send recovery email').props.disabled);
    const challenge=()=>nodes(h.tree).find(n=>n.type?.name==='TurnstileCheck');
    challenge().props.onToken('single-use-recovery-token');h.render();
    nodes(h.tree).find(n=>n.type==='form').props.onSubmit(event());await h.settle();
    const call=h.calls.find(c=>c.name==='resetPasswordForEmail');
    assert.equal(call.args[1].captchaToken,'single-use-recovery-token');
    assert.equal(new URL(call.args[1].redirectTo).pathname,'/account/update-password');
    assert.equal(challenge().props.resetKey,1);assert(byText(h,'button','Send recovery email').props.disabled);
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;h.render();
    assert(!challenge());assert.equal(byText(h,'button','Send recovery email').props.disabled,false);
  } finally { h.close();if(previous===undefined)delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;else process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY=previous; }
});

test('recovery keeps its form available for subsequent emails and retries after delivery limits', async () => {
  const h = setup();
  let finish;
  h.handlers.resetPasswordForEmail = () => new Promise(resolve => { finish = resolve; });
  const requests = () => h.calls.filter(call => call.name === 'resetPasswordForEmail');
  try {
    h.slots = []; h.effects = []; h.render(PasswordRecovery, {}); await h.settle();
    change(h, 'Account email', 'member@example.invalid');
    const firstSubmit = nodes(h.tree).find(n => n.type === 'form').props.onSubmit;
    firstSubmit(event()); firstSubmit(event()); await h.settle();
    assert.equal(requests().length, 1, 'Concurrent submissions send only one request');
    assert(byText(h, 'button', 'Please wait…').props.disabled);
    finish({ error: null }); await h.settle();
    assert.match(textOf(h.tree), /Use the newest email/);
    assert.equal(byText(h, 'button', 'Send recovery email').props.disabled, false);
    h.handlers.resetPasswordForEmail = async () => ({ error: { status: 429, code: 'over_email_send_rate_limit' } });
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(requests().length, 2);
    assert.match(textOf(h.tree), /Too many attempts/);
    assert.doesNotMatch(textOf(h.tree), /If an account exists/);
    assert.equal(byText(h, 'button', 'Send recovery email').props.disabled, false);
    h.handlers.resetPasswordForEmail = async () => ({ error: null });
    nodes(h.tree).find(n => n.type === 'form').props.onSubmit(event()); await h.settle();
    assert.equal(requests().length, 3);
    assert(requests().every(call => call.args[1].redirectTo === `${window.location.origin}/account/update-password`));
    assert(!nodes(h.tree).some(n => n.props?.role === 'alert'));
    assert(field(h, 'Account email'));
  } finally { h.close(); }
});

test('compact signup marks every required input and associates the existing password guidance',async()=>{
 const h=setup({signup:true});
 try{
  await h.settle();assert.equal(nodes(h.tree).filter(node=>node.type==='section').length,1);
  assert.equal(byText(h,'a','Sign Up').props['aria-current'],'page');assert.match(textOf(h.tree),/At least 8 characters/);
  assert.doesNotMatch(textOf(h.tree),/No required mix/);
  for(const input of nodes(h.tree).filter(node=>node.type==='input'&&node.props.required)){
   const label=nodes(h.tree).find(node=>node.type==='label'&&nodes(node).includes(input));
   assert(label);assert(nodes(label).some(node=>node.type==='span'&&node.props['aria-hidden']==='true'&&node.props.className?.includes('text-red-600')&&textOf(node)==='*'));
   assert(input.props['aria-label']);
  }
  assert.equal(field(h,'Password').props.minLength,8);assert.equal(field(h,'Confirm password').props.minLength,8);
  assert.equal(field(h,'Password').props['aria-describedby'],'password-guidance');
  assert(nodes(h.tree).some(node=>node.props?.id==='password-guidance'));
  const toggle=()=>nodes(h.tree).find(node=>node.type==='button'&&['Show password','Hide password'].includes(node.props['aria-label']));
  assert.equal(toggle().props.type,'button');change(h,'Password','eight123');change(h,'Confirm password','eight123');
  toggle().props.onClick();h.render();assert.equal(field(h,'Password').props.type,'text');assert.equal(field(h,'Confirm password').props.type,'text');
  assert.equal(field(h,'Password').props.value,'eight123');assert.equal(h.calls.filter(call=>call.name==='register').length,0);
  toggle().props.onClick();h.render();assert.equal(field(h,'Password').props.type,'password');
 }finally{h.close();}
});
test('account access keeps the regular search, mobile navigation, ask action and branding',async()=>{
 const h=setup();
 try{
  for(const route of ['/login','/signup','/account/recovery','/account/update-password']){
   h.pathname=route;h.render(SiteHeader);
   assert(nodes(h.tree).some(node=>node.props?.role==='search'));
   assert(nodes(h.tree).some(node=>node.type==='details'&&node.props.className==='mobile-menu'));
   assert(nodes(h.tree).some(node=>node.props?.title==='Ask a Question'));
   assert(nodes(h.tree).some(node=>node.props?.['aria-label']==='VisaThreads home'));
   assert.equal(byText(h,'a','Login/SignUp').props.href,'/login#sign-in');
  }
 }finally{h.close();}
});
test('recovery uses eight characters with visible guidance and required markers',async()=>{
 const h=setup();
 try{
  h.auth.user={id:'fixture'};h.slots=[];h.effects=[];h.render(PasswordRecovery,{update:true});await h.settle();
  assert.equal(field(h,'New password').props.minLength,8);assert.equal(field(h,'Confirm password').props.minLength,8);
  assert.equal(field(h,'New password').props['aria-describedby'],'password-guidance');assert.match(textOf(h.tree),/At least 8 characters/);
  assert(nodes(h.tree).some(node=>node.props?.id==='password-guidance'));
 }finally{h.close();}
});

test('reset journey validates, explains same-password rejection, retries and finishes with eight characters', async () => {
  const h=setup({user:{id:'member-a'}});
  h.handlers.getUser=async()=>({data:{user:{id:'member-a',email_confirmed_at:'2026-11-01'}},error:null});
  let attempt=0;
  h.handlers.updateUser=async()=>++attempt===1 ? {data:{user:null},error:{code:'same_password'}} : {data:{user:{id:'member-a'}},error:null};
  try {
    h.slots=[];h.effects=[];h.render(PasswordRecovery,{update:true});await h.settle();
    const submit=async()=>{nodes(h.tree).find(n=>n.type==='form').props.onSubmit(event());await h.settle();};
    change(h,'New password','1234567');change(h,'Confirm password','1234567');await submit();
    assert.match(textOf(h.tree),/between 8 and 128/);assert.equal(h.calls.filter(c=>c.name==='getUser').length,0);
    change(h,'New password','newpass8');await submit();
    assert.match(textOf(h.tree),/Passwords do not match/);assert.equal(attempt,0);
    change(h,'Confirm password','newpass8');
    nodes(h.tree).find(n=>n.props?.['aria-label']==='Show password').props.onClick();h.render();
    assert.equal(field(h,'New password').props.type,'text');assert.equal(field(h,'Confirm password').props.type,'text');
    await submit();assert.match(textOf(h.tree),/differs from your current/);assert.doesNotMatch(textOf(h.tree),/complete sign-in/);
    change(h,'New password','another8');change(h,'Confirm password','another8');await submit();
    assert.equal(attempt,2);assert.match(textOf(h.tree),/Password updated/);
    assert.equal(nodes(h.tree).filter(n=>n.type==='input'||n.type==='form').length,0);
    assert(nodes(h.tree).some(n=>n.props?.href==='/'&&textOf(n)==='Continue to community'));
    assert.equal(h.slots[1],'');assert.equal(h.slots[2],'');
  } finally {h.close();}
});

test('failed recovery callbacks never enable password changes with an older signed-in session', async () => {
  for(const failure of ['?code=missing-verifier','?error=access_denied&error_description=private-detail','#error_code=otp_expired','initialize-error']) {
    const h=setup({user:{id:'older-account'}});
    if(failure.startsWith('?'))window.location.search=failure;
    if(failure.startsWith('#'))window.location.hash=failure;
    if(failure==='initialize-error')h.handlers.initialize=async()=>({error:{code:'flow_state_expired'}});
    try {
      h.slots=[];h.effects=[];h.render(PasswordRecovery,{update:true});await h.settle();
      assert.equal(nodes(h.tree).filter(n=>n.type==='form').length,0);
      assert.match(textOf(h.tree),/couldn’t be verified/);assert.doesNotMatch(textOf(h.tree),/private-detail|missing-verifier/);
      assert(nodes(h.tree).some(n=>n.props?.href==='/account/recovery'&&textOf(n)==='request another link'));
      assert.deepEqual(h.cleanUrls,['/account/update-password']);
      assert.equal(h.calls.filter(c=>c.name==='updateUser').length,0);
    }finally{h.close();}
  }
});

test('password changes wait for callback initialization and require an authenticated session', async () => {
  const h=setup();const initialization=deferred();h.handlers.initialize=()=>initialization.promise;
  try {
    h.slots=[];h.effects=[];h.render(PasswordRecovery,{update:true});await h.settle();
    assert.match(textOf(h.tree),/Checking your session/);assert.equal(nodes(h.tree).filter(n=>n.type==='input').length,0);
    initialization.resolve({error:null});await h.settle();
    assert.equal(nodes(h.tree).filter(n=>n.type==='form').length,0);assert.match(textOf(h.tree),/latest recovery email/);
  }finally{h.close();}
});

test('recovery delivery keeps account privacy and blocks duplicate submissions before rendering', async () => {
  const h=setup();const pending=deferred();h.handlers.resetPasswordForEmail=()=>pending.promise;
  try {
    h.slots=[];h.effects=[];h.render(PasswordRecovery,{});await h.settle();
    change(h,'Account email',' member@example.invalid ');
    const submit=nodes(h.tree).find(n=>n.type==='form').props.onSubmit;
    submit(event());submit(event());await h.settle();
    assert.equal(h.calls.filter(c=>c.name==='resetPasswordForEmail').length,1);
    assert(field(h,'Account email').props.disabled);assert(byText(h,'button','Please wait').props.disabled);
    pending.resolve({error:null});await h.settle();
    assert.match(textOf(h.tree),/If an account exists/);assert.match(textOf(h.tree),/open its link in this browser/);
    assert.equal(nodes(h.tree).filter(n=>n.type==='form').length,1);
    assert.equal(h.calls.find(c=>c.name==='resetPasswordForEmail').args[0],'member@example.invalid');
  }finally{h.close();}
});

test('recovery email failures have recovery-specific feedback and allow a retry', async () => {
  const h=setup();h.handlers.resetPasswordForEmail=async()=>({error:{code:'unexpected_failure',message:'private SMTP details'}});
  try {
    h.slots=[];h.effects=[];h.render(PasswordRecovery,{});await h.settle();change(h,'Account email','member@example.invalid');
    nodes(h.tree).find(n=>n.type==='form').props.onSubmit(event());await h.settle();
    assert.match(textOf(h.tree),/couldn’t send the recovery email/);assert.doesNotMatch(textOf(h.tree),/sign-in|private SMTP/);
    assert.equal(byText(h,'button','Send recovery email').props.disabled,false);
  }finally{h.close();}
});
