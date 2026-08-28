// 模拟 OpenAI 兼容上游，用于本地联调 local-proxy
// 用法: node test/mock-upstream.js [port]
import http from 'node:http';

const PORT = Number(process.argv[2] || 9101);

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const url = req.url.split('?')[0];

    if (req.method === 'GET' && (url === '/v1/models' || url === '/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [
        { id: 'mock-model-a', object: 'model' }, { id: 'mock-model-b', object: 'model' }
      ]}));
    }

    if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/chat/completions')) {
      let j = {};
      try { j = JSON.parse(body); } catch {}
      const stream = !!j.stream;
      const wantTool = JSON.stringify(j.messages || '').includes('需要调用工具');
      const auth = req.headers['authorization'] || '';
      if (!auth.startsWith('Bearer mock-')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'mock 上游: key 无效', type: 'auth_error' } }));
      }

      if (!stream) {
        const msg = { role: 'assistant', content: `非流式回答：你说了「${(j.messages || []).slice(-1)[0]?.content || ''}」` };
        if (wantTool) {
          msg.content = null;
          msg.tool_calls = [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/tmp/a.txt"}' } }];
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'chatcmpl-mock', object: 'chat.completion', model: j.model,
          choices: [{ index: 0, message: msg, finish_reason: wantTool ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150,
            prompt_tokens_details: { cached_tokens: 64 } }
        }));
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      });
      sse(res, { id: 'chatcmpl-mock', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
      const parts = wantTool
        ? [{ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '' } }] },
           { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] },
           { tool_calls: [{ index: 0, function: { arguments: '"/tmp/a.txt"}' } }] }]
        : [{ content: '你好' }, { content: '，' }, { content: '这是' }, { content: 'mock' }, { content: '流式' }, { content: '回答' }, { content: '。' }];
      let i = 0;
      const timer = setInterval(() => {
        if (i < parts.length) {
          const p = parts[i++];
          sse(res, { id: 'chatcmpl-mock', choices: [{ index: 0, delta: p, finish_reason: null }] });
          return;
        }
        clearInterval(timer);
        sse(res, { id: 'chatcmpl-mock', choices: [{ index: 0, delta: {}, finish_reason: wantTool ? 'tool_calls' : 'stop' }] });
        sse(res, { id: 'chatcmpl-mock', choices: [], usage: { prompt_tokens: 200, completion_tokens: 42, total_tokens: 242,
          prompt_tokens_details: { cached_tokens: 128 } } });
        res.write('data: [DONE]\n\n');
        res.end();
      }, 30);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `mock 上游: 未知路径 ${req.method} ${url}`, type: 'not_found' } }));
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`[mock-upstream] listening on http://127.0.0.1:${PORT}/v1`));
