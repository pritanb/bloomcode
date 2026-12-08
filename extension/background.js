// Talks to the BloomCode app on this computer. Only this worker holds the capture token;
// the script running on LeetCode never sees it.
const DEFAULT_PORT = 4317;

async function callApp(method, body) {
  const { token = '', port = DEFAULT_PORT } = await chrome.storage.local.get(['token', 'port']);
  if (!token)
    return { ok: false, setup: true, error: 'Add your capture token in the options first.' };
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/capture`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    return { ok: false, error: 'BloomCode is not running. Open it and try again.' };
  }
  const data = await response.json().catch(() => null);
  if (response.ok) return { ok: true, data };
  // A wrong token is turned away as unauthenticated, or as a foreign origin on a save.
  if (response.status === 401 || response.status === 403)
    return {
      ok: false,
      setup: true,
      error: 'BloomCode refused the capture token. Copy it again from Settings.',
    };
  if (data?.error?.code === 'VALIDATION')
    return { ok: false, error: 'BloomCode could not read this submission.' };
  return { ok: false, error: data?.error?.message ?? `BloomCode answered ${response.status}.` };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === 'capture') {
    void callApp('POST', message.capture).then(sendResponse);
    return true;
  }
  if (message?.type === 'test') {
    void callApp('GET').then(sendResponse);
    return true;
  }
  if (message?.type === 'options') void chrome.runtime.openOptionsPage();
  return false;
});
chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage());
