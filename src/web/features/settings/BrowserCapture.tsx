import { Puzzle } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../app/api';
import { CopyButton, ErrorNotice } from '../../components/ui';
import { Panel } from '../../components/kit';
import { Help } from './settings-parts';

/** Pairing for the browser extension that saves rated LeetCode submissions. */
export function BrowserCapture() {
  const token = useQuery({
    queryKey: ['capture-token'],
    queryFn: () => api.get<{ token: string }>('/capture/token'),
    staleTime: Infinity,
  });
  return (
    <Panel title="Browser capture" icon={Puzzle}>
      <p className="text-[0.9375rem]">
        Rate an accepted LeetCode submission in Chrome and it is saved here with your code, then
        comes back for review after 1, 3, 7 and 14 days.
      </p>
      <Help>
        Load the <code>extension</code> folder in Chrome (Extensions → Developer mode → Load
        unpacked), open the extension’s options and paste this token. The folder is in this project,
        and as a ZIP on the release page. The token can save a capture and nothing else, and
        BloomCode must be open when you rate.
      </Help>
      <div className="flex flex-wrap items-center gap-2">
        {token.data && <CopyButton text={token.data.token}>Copy capture token</CopyButton>}
      </div>
      <ErrorNotice error={token.error} />
    </Panel>
  );
}
