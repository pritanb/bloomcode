const token = document.getElementById('token');
const port = document.getElementById('port');
const status = document.getElementById('status');

chrome.storage.local.get(['token', 'port']).then((saved) => {
  token.value = saved.token ?? '';
  port.value = saved.port ?? 4317;
});
document.getElementById('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  await chrome.storage.local.set({ token: token.value.trim(), port: Number(port.value) });
  status.textContent = 'Testing…';
  const result = await chrome.runtime.sendMessage({ type: 'test' });
  status.textContent = result?.ok
    ? 'Connected to BloomCode. Rate your next accepted submission on LeetCode.'
    : (result?.error ?? 'Could not reach BloomCode.');
});
