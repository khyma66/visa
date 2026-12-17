import type {ChatEvidence} from './dev-chat-retrieval';

export type EvidenceClaim = {statement:string;source:number;quote:string};
const normalized=(value:string)=>value.normalize('NFKC').replace(/\s+/g,' ').trim().toLocaleLowerCase('en-US');
const DATE_OR_DURATION=/\b(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,4}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,4}\s*(?:days?|weeks?|months?|years?))\b/gi;

/** Mechanical evidence gate; semantic checking is performed separately. */
export function validEvidenceClaims(value:unknown,sources:ChatEvidence[]):EvidenceClaim[] {
  if(!Array.isArray(value))return [];
  const accepted:EvidenceClaim[]=[];
  for(const candidate of value.slice(0,8)){
    if(!candidate||typeof candidate!=='object')continue;
    const {statement,source,quote}=candidate as Partial<EvidenceClaim>;
    if(typeof statement!=='string'||typeof quote!=='string'||!Number.isInteger(source)||!source||source<1||source>sources.length)continue;
    const text=statement.trim(),support=quote.trim();
    if(text.length<8||text.length>500||support.length<8||support.length>300||/\[\d+\]|https?:\/\//i.test(text))continue;
    if(!/^one\s+(?:poster\s+(?:asked|reported)|commenter\s+suggested)\b/i.test(text))continue;
    if(/\b(?:all users|everyone|no (?:other )?posts?|the entire archive|all posts|most people|common(?:ly)?|frequent(?:ly)?|generally|often|sometimes|several|multiple|many|a few|some users|some respondents|respondents|commenters|source\s+\d+)\b/i.test(text))continue;
    if(/\bcommunity members\b.{0,60}\b(?:advise|say|suggest|report)\b/i.test(text))continue;
    if(/\basked\s+(?:what|whether|why|how)\s+(?:remains?|is|was)\s+unresolved\b/i.test(text))continue;
    // Do not expand or move a date/duration beyond the verbatim support provided.
    if((text.match(DATE_OR_DURATION)??[]).some(part=>!normalized(support).includes(normalized(part))))continue;
    if(/\b(?:uscis|dhs|consulate|immigration law)\b.{0,100}\b(?:no longer|always|never|must|required|requires|guarantee|automatically|cannot|can't|will not)\b/i.test(text)
      && !/\b(?:asked|questioned|wondered)\b/i.test(text))continue;
    const item=sources[source-1];
    if(!normalized(`${item.title}\n${item.excerpt}`).includes(normalized(support)))continue;
    // Preserve whether the evidence was the original post or a reply.
    const [post,...replies]=item.excerpt.split('\nReply: ');
    const inPost=normalized(`${item.title}\n${post}`).includes(normalized(support));
    const inReply=replies.some(reply=>normalized(reply).includes(normalized(support)));
    if(!inPost&&inReply&&/^one poster\b/i.test(text))continue;
    if(inPost&&!inReply&&/^one commenter\b/i.test(text))continue;
    if(!accepted.some(row=>normalized(row.statement)===normalized(text)))accepted.push({statement:text,source,quote:support});
    if(accepted.length===4)break;
  }
  return accepted;
}
export function supportedClaimIndexes(value:unknown,count:number):Set<number>{
  const accepted=new Set<number>();
  if(!Array.isArray(value))return accepted;
  for(const item of value){
    if(!item||typeof item!=='object')continue;
    const row=item as {index?:unknown;supported?:unknown};
    if(typeof row.index==='number'&&Number.isInteger(row.index)&&row.index>=0&&row.index<count&&row.supported===true)accepted.add(row.index);
  }
  return accepted;
}
