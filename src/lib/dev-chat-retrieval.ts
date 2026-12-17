import type { CommunityFeed, Question, Answer } from './types';
import { usVisaPost } from './post-presentation';

const STOP = new Set('a an and are as at be by can do does for from give how i in is it me of on or people post posts recent related show summarize summary tell the them these this to us visa visas was were what when where which who why with you your experience experiences'.split(' '));
const canonical = (word: string) => ({ h4:'h4', h1b:'h1b', ead:'ead', opt:'opt', stem:'stem', stamping:'stamp', stamped:'stamp', stamps:'stamp', issues:'issue', problems:'problem', experiences:'experience', delays:'delay', timelines:'timeline', renewals:'renewal' } as Record<string,string>)[word] ?? word.replace(/(?:ing|ed|s)$/, '');
const normalizeVisaText = (value:string) => value.toLowerCase().replace(/\b([hfjlb])[-\s]?(1b?|4|2)\b/g,(_match,letter,number)=>`${letter}${number}`).replace(/\b(ds|i)[-\s](160|140|765|94)\b/g,(_match,prefix,number)=>`${prefix}${number}`);
export function chatTerms(value: string): string[] {
  return [...new Set((normalizeVisaText(value).match(/[a-z0-9]+/g) ?? []).map(canonical).filter(word => word.length > 1 && !STOP.has(word)))];
}
const VISA_TOPIC = /^(?:h1b|h4|f1|j1|l1|ead|opt|stem|ds160|i140|i765)$/;
export function isContextualFollowup(question:string):boolean {
  const terms=chatTerms(question);
  // An explicitly named visa topic starts a new search even after “what about”.
  if(terms.some(term=>VISA_TOPIC.test(term)))return false;
  return terms.length<2 || /^(?:and\b|what about\b|why\b|how about\b|summari[sz]e\b|can you summar)/i.test(question.trim())
    || /\b(?:those|these|them|their|that|above|earlier|previous|same posts?|the posts?|the replies)\b/i.test(question);
}
export function conversationTopic(questions:string[]):string {
  const recent=questions.slice(-6).filter(value=>typeof value==='string').map(value=>value.slice(0,800));
  return [...recent].reverse().find(value=>chatTerms(value).some(term=>VISA_TOPIC.test(term)))
    ?? [...recent].reverse().find(value=>!isContextualFollowup(value)) ?? recent.at(-1) ?? '';
}
export type ChatEvidence = { id: string; title: string; excerpt: string; date: string; url: string; score: number; coverage:'direct'|'partial' };
type Indexed = { question: Question; replies: Answer[]; tokens: Map<string,number>; subjectTerms: Set<string>; titleTerms: Set<string>; length: number; searchable: string };
function indexQuestion(question: Question, replies: Answer[]): Indexed {
  const searchable = normalizeVisaText([question.title, question.body, question.visa_type, ...question.tags, ...replies.map(row => row.body)].join(' '));
  const tokens = new Map<string,number>();
  for (const term of (searchable.match(/[a-z0-9]+/g) ?? []).map(canonical)) tokens.set(term, (tokens.get(term) ?? 0) + 1);
  return { question, replies, tokens, subjectTerms:new Set(chatTerms(`${question.title} ${question.body} ${question.tags.join(' ')}`)),
    titleTerms:new Set(chatTerms(question.title)), length: [...tokens.values()].reduce((a,b) => a+b,0), searchable };
}
function focusedExcerpt(body:string,terms:string[],limit:number) {
  if(body.length<=limit)return body;
  const normalized=normalizeVisaText(body);
  const positions=[0,...terms.map(term=>normalized.indexOf(term)).filter(index=>index>=0).map(index=>Math.max(0,index-140))];
  const ranked=positions.map(start=>{
    const excerpt=body.slice(start,start+limit);
    const present=new Set(chatTerms(excerpt));
    return {excerpt,score:terms.filter(term=>present.has(term)).length,start};
  }).sort((a,b)=>b.score-a.score||a.start-b.start)[0];
  return `${ranked.start?'…':''}${ranked.excerpt}${ranked.start+limit<body.length?'…':''}`;
}
export function createChatRetriever(feed: CommunityFeed) {
  const docs = feed.questions.filter(row => row.status !== 'archived' && Boolean(usVisaPost(row)))
    .map(question => indexQuestion(question, (feed.answersByQuestionId[question.id] ?? []).filter(row => row.status === 'active')));
  const frequency = new Map<string,number>();
  for (const doc of docs) for (const term of doc.tokens.keys()) frequency.set(term,(frequency.get(term) ?? 0)+1);
  const meanLength = docs.reduce((sum,doc)=>sum+doc.length,0)/Math.max(docs.length,1);
  return (question: string, previousUserQuestion = '', limit = 7, previousSourceIds:string[] = []): ChatEvidence[] => {
    const followup = isContextualFollowup(question);
    const terms = chatTerms(followup ? `${previousUserQuestion} ${question}` : question);
    if (!terms.length) return [];
    const previousIds=new Set(previousSourceIds.slice(0,7));
    const focused=followup&&previousIds.size>0?docs.filter(doc=>previousIds.has(doc.question.id)):[];
    if(followup&&previousIds.size>0&&!focused.length)return [];
    const pool=focused.length?focused:docs;
    const anchors=terms.filter(term=>/^(?:h1b|h4|f1|j1|l1|ead|opt|stem|stamp|interview|extension|renewal|delay|rfe|ds160|i140|i765)$/.test(term));
    const visaCodes=['h1b','h4','f1','j1','l1'];
    const requestedVisa=anchors.filter(term=>visaCodes.includes(term));
    const eligible=(doc:Indexed, required:string[])=>{
      const heading=new Set(chatTerms(doc.question.title));
      const headingVisa=visaCodes.filter(term=>heading.has(term));
      return required.every(term=>doc.subjectTerms.has(term))
        && !(required.includes('ead') && /\b(?:no|without|not applying for)\s+(?:an?\s+)?ead\b/i.test(doc.question.body))
        && !(requestedVisa.length && headingVisa.length && requestedVisa.every(term=>!heading.has(term)));
    };
    const direct=focused.length>0||pool.some(doc=>eligible(doc,anchors));
    const required=focused.length?[]:direct?anchors:anchors.filter(term=>term!=='stamp'&&term!=='interview'&&term!=='delay');
    const coverage=direct?'direct':'partial';
    const phrase = terms.filter(term => term.length > 2).join(' ');
    return pool.map(doc => {
      const matches = terms.filter(term => doc.tokens.has(term));
      if (!matches.length) return null;
      // Topic terms belong to the post itself, not incidental replies. Avoid broad visa-type co-occurrence.
      if (!focused.length && !eligible(doc,required)) return null;
      if (!focused.length && terms.length >= 3 && matches.length < 2) return null;
      if (/\b(?:issues?|problems?|challenges?)\b/i.test(question) && !/\b(?:issue|problem|challenge|pending|delay|rfe|deni|reject|worried|concern|expir|travel|employment|layoff|unemploy)/i.test(doc.question.body)) return null;
      let score = 0;
      for (const term of matches) {
        const tf = doc.tokens.get(term)!;
        const idf = Math.log(1 + (docs.length - (frequency.get(term) ?? 0) + 0.5) / ((frequency.get(term) ?? 0) + 0.5));
        score += idf * (tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * doc.length / Math.max(meanLength,1))));
        if (doc.titleTerms.has(term)) score += idf * 2.5;
        else if (doc.subjectTerms.has(term)) score += idf * 0.7;
      }
      score *= (0.4 + 0.6 * matches.length / terms.length);
      if (phrase && doc.searchable.includes(phrase)) score += 4;
      return { doc, score };
    }).filter((row): row is {doc:Indexed;score:number} => Boolean(row && row.score > 0))
      .sort((a,b) => b.score-a.score || b.doc.question.created_at.localeCompare(a.doc.question.created_at))
      .slice(0,limit).map(({doc,score}) => ({ id:doc.question.id, title:doc.question.title,
        excerpt:[focusedExcerpt(doc.question.body,terms,focused.length?1800:900), ...doc.replies
          .map(reply=>({reply,match:chatTerms(reply.body).filter(term=>terms.includes(term)).length}))
          .sort((a,b)=>b.match-a.match).slice(0,2)
          .map(({reply}) => `Reply: ${focusedExcerpt(reply.body,terms,320)}`)].join('\n'),
        date:doc.question.created_at.slice(0,10), url:`/us/en/questions/${encodeURIComponent(doc.question.id)}`, score, coverage }));
  };
}
