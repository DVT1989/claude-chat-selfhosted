'use client';

import { useEffect } from 'react';
import ErrorScreen from '@/components/ErrorScreen';
import { reportClientError } from '@/components/ErrorReporter';

export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { reportClientError(error.message, error.stack, 'boundary'); }, [error]);
  return (
    <div className="h-full flex">
      <ErrorScreen title="Er ging iets mis" text="Deze pagina kon niet worden geladen. Probeer het opnieuw of ga terug naar je chats." onRetry={reset} digest={error.digest} />
    </div>
  );
}
