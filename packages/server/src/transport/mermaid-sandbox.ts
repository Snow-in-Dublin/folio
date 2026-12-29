import { createReadStream, existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import type { WebAssets } from './static.ts'

const SANDBOX_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ')

export const MERMAID_SANDBOX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
  }
</style>
<script src="/sandbox/mermaid/mermaid.min.js"></script>
</head>
<body>
<div id="folio-mermaid-stage"></div>
<script>
(function () {
  var queue = Promise.resolve();
  var stage = document.getElementById('folio-mermaid-stage');

  function post(payload) {
    try {
      window.parent.postMessage(Object.assign({ channel: 'folio-mermaid' }, payload), '*');
    } catch (_) {}
  }

  function cleanupTemp(renderId) {
    try {
      var byId = document.getElementById(renderId);
      if (byId) byId.remove();
      var byDiv = document.getElementById('d' + renderId);
      if (byDiv) byDiv.remove();
      if (stage) stage.textContent = '';
    } catch (_) {}
  }

  window.addEventListener('message', function (ev) {
    if (window.origin !== 'null' || window.top === window || ev.source !== window.parent) return;
    var data = ev.data;
    if (!data || data.channel !== 'folio-mermaid' || data.type !== 'render') return;
    queue = queue.then(function () {
      var reqId = typeof data.id === 'string' ? data.id : '';
      var renderId = typeof data.renderId === 'string' && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(data.renderId)
        ? data.renderId
        : 'fmmd_tpl';
      var code = typeof data.code === 'string' ? data.code : '';
      if (!window.mermaid) {
        post({ type: 'result', id: reqId, ok: false, error: 'Mermaid engine unavailable' });
        return;
      }
      try {
        window.mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme: data.theme === 'dark' ? 'dark' : 'base',
          themeVariables: data.themeVariables && typeof data.themeVariables === 'object' ? data.themeVariables : {},
          fontFamily: typeof data.fontFamily === 'string' && data.fontFamily !== '' ? data.fontFamily : 'system-ui, sans-serif',
        });
      } catch (initErr) {
        post({
          type: 'result',
          id: reqId,
          ok: false,
          error: initErr && initErr.message ? initErr.message : String(initErr),
        });
        return;
      }
      return Promise.resolve()
        .then(function () {
          return window.mermaid.render(renderId, code);
        })
        .then(function (result) {
          cleanupTemp(renderId);
          post({
            type: 'result',
            id: reqId,
            ok: true,
            svg: result && typeof result.svg === 'string' ? result.svg : '',
            diagramType: result && typeof result.diagramType === 'string' ? result.diagramType : '',
          });
        })
        .catch(function (err) {
          cleanupTemp(renderId);
          post({
            type: 'result',
            id: reqId,
            ok: false,
            error: err && err.message ? err.message : String(err),
          });
        });
    });
  });

  if (window.mermaid) {
    post({ type: 'ready' });
  } else {
    post({ type: 'load-error', error: 'Mermaid script failed to load' });
  }
})();
</script>
</body>
</html>`

export function serveMermaidSandbox(res: ServerResponse, head: boolean): void {
  const buf = Buffer.from(MERMAID_SANDBOX_HTML, 'utf8')
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': SANDBOX_CSP,
  })
  res.end(head ? undefined : buf)
}

async function resolveMermaidScriptFile(web?: WebAssets): Promise<string | null> {
  if (web !== undefined) {
    try {
      const root = await realpath(web.root)
      const built = await realpath(path.join(root, 'sandbox', 'mermaid.min.js'))
      if (built.startsWith(root + path.sep)) return built
    } catch {
      // Fall through to monorepo node_modules fallback during source dev.
    }
  }
  const fallbacks = [
    path.resolve(import.meta.dirname, '../../../web/node_modules/mermaid/dist/mermaid.min.js'),
    path.resolve(import.meta.dirname, '../../../../node_modules/mermaid/dist/mermaid.min.js'),
  ]
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export async function serveSandboxMermaidAsset(res: ServerResponse, subPath: string, head: boolean, web?: WebAssets): Promise<boolean> {
  const clean = subPath.replace(/^\/+/, '')
  if (clean !== 'mermaid.min.js') return false

  const filePath = await resolveMermaidScriptFile(web)
  if (filePath === null) return false

  const info = await stat(filePath).catch(() => undefined)
  if (info === undefined || !info.isFile()) return false

  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': String(info.size),
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Allow-Origin': '*',
  })
  if (head) {
    res.end()
    return true
  }
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath)
    const onClose = (): void => {
      stream.destroy()
      resolve()
    }
    res.once('close', onClose)
    stream.on('error', error => {
      res.off('close', onClose)
      reject(error)
    })
    stream.on('end', () => {
      res.off('close', onClose)
      resolve()
    })
    stream.pipe(res)
  })
  return true
}
