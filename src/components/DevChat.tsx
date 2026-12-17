'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowUp, MessageSquarePlus } from 'lucide-react';

type Source = {id:string;title:string;date:string;url:string};
type Turn = {role:'user'|'assistant';text:string;sources?:Source[];contextOnly?:boolean};
type Session = {id:string;title:string;updatedAt:number;turns:Turn[]};
const STORAGE = 'visathreads-dev-chat-v1';
const fresh = ():Session => ({id:crypto.randomUUID(),title:'New conversation',updatedAt:Date.now(),turns:[]});

function AnswerText({text,sources}:{text:string;sources:Source[]}) {
  return <>{text.split(/(\[\d+\])/g).map((part,index)=>{
    const match=/^\[(\d+)\]$/.exec(part);
    const number=match?Number(match[1]):0;
    const source=number>0?sources[number-1]:undefined;
    return source?<sup key={index} className="ml-0.5 align-super text-[0.7em] font-semibold leading-none"><Link href={source.url} title={source.title} aria-label={`Source ${number}: ${source.title}`} className="rounded px-0.5 text-blue-700 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700">{number}</Link></sup>:part;
  })}</>;
}

export function DevChat({latestPostDate}:{latestPostDate:string}) {
  const [sessions,setSessions] = useState<Session[]>([]);
  const [active,setActive] = useState('');
  const [input,setInput] = useState('');
  const [busy,setBusy] = useState(false);
  const [stage,setStage] = useState('Finding discussions…');
  const [error,setError] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const current = sessions.find(item=>item.id===active);
  useEffect(()=>{
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE) || '[]') as Session[];
      const valid = Array.isArray(saved) ? saved.filter(row=>row && typeof row.id==='string' && Array.isArray(row.turns)).slice(0,12) : [];
      const initial = valid.length ? valid : [fresh()];
      setSessions(initial); setActive(initial[0].id);
    } catch { const first=fresh();setSessions([first]);setActive(first.id); }
  },[]);
  useEffect(()=>{ if (sessions.length) try { localStorage.setItem(STORAGE,JSON.stringify(sessions.slice(0,12))); } catch { /* Storage is optional. */ } },[sessions]);
  useEffect(()=>{ bottom.current?.scrollIntoView({behavior:'smooth',block:'end'}); },[current?.turns]);
  const update = (id:string, fn:(session:Session)=>Session) => setSessions(list=>list.map(item=>{
    if(item.id!==id)return item;
    const changed=fn(item);
    return {...changed,turns:changed.turns.slice(-40)};
  }));
  const newChat = () => { if(busy)return;const next=fresh();setSessions(list=>[next,...list].slice(0,12));setActive(next.id);setError(''); };
  const clearChats = () => { if(busy)return;try{localStorage.removeItem(STORAGE);}catch{}const next=fresh();setSessions([next]);setActive(next.id);setError(''); };
  async function send() {
    if (!current || busy || input.trim().length<3) return;
    const id=current.id, question=input.trim().slice(0,1200);
    const previousQuestions=current.turns.filter(turn=>turn.role==='user').slice(-6).map(turn=>turn.text.slice(0,800));
    const lastAnswer=[...current.turns].reverse().find(turn=>turn.role==='assistant'&&turn.sources?.length&&!turn.contextOnly);
    const previousAnswer=lastAnswer?.text.slice(0,1000) ?? '';
    const previousSourceIds=lastAnswer?.sources?.map(source=>source.id).slice(0,7) ?? [];
    setInput('');setError('');setStage('Finding discussions…');setBusy(true);
    update(id,s=>({...s,title:s.turns.length? s.title:question.slice(0,52),updatedAt:Date.now(),turns:[...s.turns,{role:'user',text:question},{role:'assistant',text:'',sources:[]}]}));
    const append = (fn:(turn:Turn)=>Turn) => update(id,s=>({...s,turns:s.turns.map((turn,index)=>index===s.turns.length-1?fn(turn):turn)}));
    let received=false;
    try {
      const response=await fetch('/api/dev-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question,previousQuestions,previousAnswer,previousSourceIds})});
      if(!response.ok){const problem=await response.json().catch(()=>({})) as {error?:unknown};throw new Error(typeof problem.error==='string'?problem.error:'Chat is unavailable.');}
      if(response.headers.get('content-type')?.includes('application/json')){
        const value=await response.json() as {answer?:string;sources?:Source[]};append(turn=>({...turn,text:value.answer??'No answer available.',sources:value.sources??[]}));return;
      }
      if(!response.body)throw new Error('Chat stream is unavailable.');
      const reader=response.body.getReader(), decoder=new TextDecoder();let buffer='';
      while(true){
        const {done,value}=await reader.read();if(done)break;
        buffer+=decoder.decode(value,{stream:true});const lines=buffer.split('\n');buffer=lines.pop()??'';
        for(const line of lines){if(!line.trim())continue;const event=JSON.parse(line);
          if(event.type==='sources')append(turn=>({...turn,sources:event.sources,contextOnly:event.contextOnly===true}));
          if(event.type==='status')setStage(event.stage==='checking'?'Checking the sources…':'Finding discussions…');
          if(event.type==='delta'){received=true;append(turn=>({...turn,text:turn.text+event.text}));}
          if(event.type==='error')throw new Error(event.message);
        }
      }
      append(turn=>({...turn,text:turn.text||'I could not form a supported answer from these discussions.'}));
    } catch(cause) { const message=cause instanceof Error?cause.message:'Chat is unavailable.';
      if(received)setError(message);else append(turn=>({...turn,text:message})); }
    finally { setBusy(false); }
  }
  return <div className="mx-auto flex min-h-[75vh] max-w-6xl gap-5 px-4 py-6 sm:px-6">
    <aside className="hidden w-56 shrink-0 border-r border-slate-200 pr-4 md:block" aria-label="Saved conversations">
      <button type="button" onClick={newChat} className="mb-5 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-slate-300 px-3 font-semibold hover:bg-slate-50"><MessageSquarePlus size={17}/>New chat</button>
      <p className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">On this device</p>
      {sessions.map(session=><button key={session.id} type="button" onClick={()=>!busy&&setActive(session.id)} aria-current={session.id===active?'page':undefined}
        className={`mb-1 block w-full truncate rounded-lg px-3 py-2 text-left text-sm ${session.id===active?'bg-blue-50 font-semibold text-blue-900':'hover:bg-slate-50'}`}>{session.title}</button>)}
      <button type="button" onClick={clearChats} className="mt-4 text-xs font-semibold text-slate-500 underline hover:text-slate-800">Clear chat history</button>
    </aside>
    <main className="flex min-w-0 flex-1 flex-col">
      <details className="mb-4 rounded-lg border border-slate-200 p-3 md:hidden"><summary className="cursor-pointer text-sm font-semibold">Past chats on this device</summary><div className="mt-3 space-y-1">{sessions.map(session=><button key={session.id} type="button" onClick={()=>!busy&&setActive(session.id)} className="block w-full truncate rounded-lg px-2 py-2 text-left text-sm hover:bg-slate-50">{session.title}</button>)}<button type="button" onClick={clearChats} className="px-2 py-2 text-xs font-semibold text-slate-500 underline">Clear chat history</button></div></details>
      <header className="mb-6 border-b border-slate-200 pb-4"><div className="flex items-center justify-between gap-3"><div><p className="text-xs font-bold uppercase tracking-wide text-blue-700">Development preview</p><h1 className="text-2xl font-bold text-slate-950">Ask the community archive</h1></div><button type="button" onClick={newChat} className="rounded-lg border border-slate-300 px-3 py-2 text-sm md:hidden">New chat</button></div><p className="mt-2 text-sm text-slate-600">Get a short synthesis of public discussions, with links to the posts behind it. Latest archived post: {latestPostDate}.</p></header>
      <div className="flex-1 space-y-5" aria-live="polite">
        {!current?.turns.length&&<div className="rounded-2xl border border-slate-200 bg-slate-50 p-6"><p className="font-semibold">What would you like to know?</p><p className="mt-2 text-sm text-slate-600">Try “What issues have people faced with STEM OPT?” or “Summarize H-4 EAD stamping experiences.”</p></div>}
        {current?.turns.map((turn,index)=><div key={index} className={turn.role==='user'?'ml-auto max-w-[85%] rounded-2xl bg-blue-700 px-4 py-3 text-white':'max-w-3xl rounded-2xl border border-slate-200 bg-white px-5 py-4 text-slate-900'}>
          <p className="whitespace-pre-wrap text-sm leading-7">{turn.role==='assistant'?<AnswerText text={turn.text||(busy?stage:'Thinking…')} sources={turn.contextOnly?[]:turn.sources??[]}/>:turn.text}</p>
          {turn.role==='assistant'&&Boolean(turn.sources?.length)&&<details className="mt-3 text-xs text-slate-600" open={turn.contextOnly||undefined}><summary className="w-fit cursor-pointer font-medium text-slate-500 hover:text-blue-700">{turn.contextOnly?'Related discussions — no verified summary':`${turn.sources?.length} ${turn.sources?.length===1?'source':'sources'}`}</summary><ol className="mt-2 space-y-1.5">{turn.sources?.map((source,n)=><li key={source.id}><span className="mr-1 text-slate-500">{n+1}.</span><Link className="text-blue-700 hover:underline" href={source.url}>{source.title}</Link><span className="ml-2 text-slate-500">{source.date}</span></li>)}</ol></details>}
        </div>)}<div ref={bottom}/>
      </div>
      <div className="sticky bottom-0 mt-6 bg-white pt-3"><form onSubmit={event=>{event.preventDefault();void send();}} className="flex items-end gap-2 rounded-2xl border border-slate-300 bg-white p-2 shadow-sm"><textarea value={input} onChange={event=>setInput(event.target.value)} onKeyDown={event=>{if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();void send();}}} maxLength={1200} rows={2} placeholder="Ask about visa experiences…" aria-label="Your question" className="max-h-40 min-h-12 flex-1 resize-y p-2 text-sm outline-none"/><button type="submit" disabled={busy||input.trim().length<3} aria-label="Send question" className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-700 text-white disabled:opacity-50"><ArrowUp size={20}/></button></form>{error&&<p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}<p className="mt-2 text-center text-xs text-slate-500">History is saved on this device. Questions and relevant public posts are sent to Groq. Community reports are not legal advice.</p></div>
    </main>
  </div>;
}
