import { notFound } from 'next/navigation';
import { DevChat } from '@/components/DevChat';
import archive from '@visa/archive';

export const metadata = { title:'Community archive assistant · VisaThreads', robots:{index:false,follow:false} };
export default function AssistantPage() {
  if (process.env.NEXT_PUBLIC_DEPLOYMENT_TARGET !== 'development-sandbox'
    || process.env.NEXT_PUBLIC_SUPABASE_URL !== 'https://ppdwysmeistjxzjpmxyk.supabase.co') notFound();
  const latestPostDate=archive.questions.reduce((latest,row)=>row.created_at>latest?row.created_at:latest,'').slice(0,10);
  return <DevChat latestPostDate={latestPostDate}/>;
}
