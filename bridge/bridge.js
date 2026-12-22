// Runs commands from the sync service (same container, loopback only) in one Letterboxd tab.
import * as page from './page.js';

const SERVICE = 'ws://127.0.0.1:8081';
let socket = null;

async function tab() {
  const [first] = await chrome.tabs.query({});
  return first ?? chrome.tabs.create({ url: 'about:blank' });
}

const commands = {
  async navigate(url) {
    await chrome.tabs.update((await tab()).id, { url, active: true });
  },
  async run(name, ...args) {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: (await tab()).id }, world: 'MAIN', func: page[name], args,
    });
    return injection.result;
  },
};

function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  socket = new WebSocket(SERVICE);
  socket.onmessage = async ({ data }) => {
    const { id, command, args } = JSON.parse(data);
    if (command === 'ping') return; // the message itself keeps this worker alive
    const reply = await commands[command](...args).then((result) => ({ result }), (error) => ({ error: error.message }));
    socket.send(JSON.stringify({ id, ...reply }));
  };
  socket.onclose = () => setTimeout(connect, 2000);
}

chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
connect();
