import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function fetchCodexCatalog(exe, modelProvider) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) delete env[key];
    const worker = spawn(exe, ['app-server', '--listen', 'stdio://'], {
      windowsHide: true, env, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: worker.stdout });
    const list = [];
    const cursors = new Set();
    let id = 1;
    let finished = false;

    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      worker.stdin.end();
      // 如果关闭标准输入后 app-server 仍在运行，就终止本次启动的子进程。
      const grace = setTimeout(() => worker.kill(), 1200);
      worker.once('exit', () => clearTimeout(grace));
      if (error) reject(error);
      else resolve(list);
    }

    function send(message) {
      worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }

    function nextPage(cursor) {
      id += 1;
      send({ id, method: 'model/list', params: { includeHidden: true, limit: 100, ...(modelProvider ? { modelProvider } : {}), ...(cursor ? { cursor } : {}) } });
    }

    const timer = setTimeout(() => finish(Error('Codex 模型目录读取超时。')), 9000);
    worker.on('error', () => finish(Error('无法启动 Codex 模型目录服务。')));
    worker.stdin.on('error', () => finish(Error('Codex 模型目录连接中断。')));
    worker.on('close', () => finish(Error('Codex 模型目录服务提前退出。')));
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (finished || message.id !== id) return;
      if (message.error) return finish(Error('Codex 未能返回模型目录。'));
      if (id === 1) {
        send({ method: 'initialized' });
        return nextPage();
      }
      if (!Array.isArray(message.result?.data)) return finish(Error('Codex 模型目录格式不正确。'));
      list.push(...message.result.data);
      const cursor = message.result.nextCursor;
      if (!cursor) return finish();
      if (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 20) {
        return finish(Error('Codex 模型目录分页失败。'));
      }
      cursors.add(cursor);
      nextPage(cursor);
    });
    send({
      id, method: 'initialize',
      params: { clientInfo: { name: 'codex-delegate-catalog', version: '1.4.0' } },
    });
  });
}
