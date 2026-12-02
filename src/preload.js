const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);
const on = (ch) => (fn) => {
  const h = (_e, payload) => fn(payload);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('nollama', {
  getConfig: invoke('config:get'),
  setConfig: invoke('config:set'),
  listModels: invoke('models:list'),
  showModel: invoke('models:show'),
  listProviders: invoke('providers:list'),
  saveProviders: invoke('providers:save'),
  testProvider: invoke('providers:test'),
  listChats: invoke('chats:list'),
  getChat: invoke('chats:get'),
  createChat: invoke('chats:create'),
  deleteChat: invoke('chats:delete'),
  updateChat: invoke('chats:update'),
  send: invoke('chat:send'),
  retry: invoke('chat:retry'),
  stop: invoke('chat:stop'),
  confirmReply: invoke('chat:confirm-reply'),
  extSnapshot: invoke('ext:snapshot'),
  extReload: invoke('ext:reload'),
  extToggle: invoke('ext:toggle'),
  runTool: invoke('ext:runTool'),
  logs: invoke('ext:logs'),
  clearLogs: invoke('ext:clearLogs'),
  open: invoke('ext:open'),
  scaffold: invoke('ext:scaffold'),
  pickImages: invoke('dialog:pickImages'),
  pickFolder: invoke('dialog:pickFolder'),
  pickKeyFile: invoke('dialog:pickKeyFile'),
  onChatEvent: on('chat:event'),
  onConfirm: on('chat:confirm'),
  onExtChanged: on('ext:changed'),
  onLog: on('ext:log'),
});
