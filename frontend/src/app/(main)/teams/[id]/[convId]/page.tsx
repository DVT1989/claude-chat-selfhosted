import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import ChatWindow from '@/components/chat/ChatWindow';
import type { ConversationDetail, Message } from '@/types';

async function getConversation(id: string, cookieHeader: string): Promise<ConversationDetail | null> {
  try {
    // Server-side fetch directly to backend (internal Docker network)
    const res = await fetch(`http://backend:4000/conversations/${id}`, {
      headers: { Cookie: cookieHeader },
      cache: 'no-store',
    });
    if (res.status === 401) redirect('/login');
    if (!res.ok) return null;
    const data = await res.json() as {
      conversation: ConversationDetail;
      messages: Message[];
      has_more?: boolean;
      connectors: ConversationDetail['connectors'];
    };
    return {
      ...data.conversation,
      messages: data.messages,
      has_more: data.has_more,
      connectors: data.connectors,
    };
  } catch {
    return null;
  }
}

export default async function TeamConversationPage({
  params,
}: {
  params: Promise<{ id: string; convId: string }>;
}) {
  const { convId: id } = await params;
  const cookieStore = await cookies();
  const cookieHeader = cookieStore.toString();

  const conversation = await getConversation(id, cookieHeader);
  if (!conversation) notFound();

  const meta = ((conversation as { metadata?: Record<string, unknown> | null }).metadata ?? {}) as Record<string, unknown>;

  return (
    <div className="h-full flex flex-col">
      {/* keyed: every conversation gets its own window, nothing of a previous chat's run carries over */}
      <ChatWindow
        key={conversation.id}
        conversationId={conversation.id}
        initialMessages={conversation.messages}
        initialHasMore={!!conversation.has_more}
        agentId={typeof meta.agent_id === 'string' ? meta.agent_id : null}
      />
    </div>
  );
}
