// 入口：启动应用
import { App } from './ui/app.js';

const app = new App();
app.init().catch((err) => {
  console.error(err);
  const el = document.createElement('p');
  el.className = 'fatal';
  el.textContent = 'GridCraft failed to start: ' + (err && err.message ? err.message : String(err));
  document.body.append(el);
});
