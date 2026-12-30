import { createReadStream, existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)

let cachedKatexDist: string | null | undefined

function resolveKatexDist(): string | null {
  if (cachedKatexDist !== undefined) return cachedKatexDist
  try {
    const pkgPath = require.resolve('katex/package.json')
    cachedKatexDist = path.join(path.dirname(pkgPath), 'dist')
    return cachedKatexDist
  } catch {
    // pnpm strict isolation: fall back to sibling @folio/web node_modules in monorepo
    const candidates = [
      path.resolve(import.meta.dirname, '../../../web/node_modules/katex/dist'),
      path.resolve(import.meta.dirname, '../../../../node_modules/katex/dist'),
    ]
    for (const dir of candidates) {
      if (existsSync(path.join(dir, 'katex.min.js'))) {
        cachedKatexDist = dir
        return cachedKatexDist
      }
    }
    cachedKatexDist = null
  }
  return cachedKatexDist
}

const KATEX_CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
}

const SANDBOX_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ')

export const WIDGET_SANDBOX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/sandbox/katex/katex.min.css">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg-app, #faf9f6);
    color: var(--text-primary, #1f1d1a);
    font-family: var(--font-ui, system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.5;
    overflow-x: auto;
  }
  #folio-widget-root {
    padding: 12px 14px;
    min-height: 48px;
  }
  button, input, select, textarea {
    font-family: inherit;
    color: inherit;
  }
  .folio-widget-err {
    margin: 8px 0 0;
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--surface-danger-soft, #f9e9e8);
    color: var(--status-danger, #b4342d);
    font-family: var(--font-mono, monospace);
    font-size: 12px;
    white-space: pre-wrap;
  }
</style>
<script src="/sandbox/katex/katex.min.js"></script>
</head>
<body>
<div id="folio-widget-root"></div>
<script>
(function () {
  var currentId = '';
  var root = document.getElementById('folio-widget-root');

  function post(payload) {
    try {
      window.parent.postMessage(Object.assign({ channel: 'folio-widget', widgetId: currentId }, payload), '*');
    } catch (_) {}
  }

  function renderMath(latex, el, opts) {
    if (!window.katex || !el) return;
    try {
      window.katex.render(String(latex || ''), el, {
        displayMode: Boolean(opts && opts.display),
        throwOnError: false,
        strict: 'ignore',
        trust: false
      });
    } catch (_) {
      el.textContent = String(latex || '');
    }
  }

  function renderMathInElement(container) {
    if (!window.katex || !container) return;
    var nodes = container.querySelectorAll('[data-latex]');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      renderMath(node.getAttribute('data-latex') || '', node, { display: node.getAttribute('data-display') === 'true' });
    }
  }

  function reportHeight() {
    var h = Math.max(64, Math.ceil(root.scrollHeight + 4));
    post({ type: 'resize', height: h });
  }

  window.folio = {
    renderMath: renderMath,
    renderMathInElement: renderMathInElement,
    resize: function (h) {
      if (typeof h === 'number' && isFinite(h) && h > 0) post({ type: 'resize', height: Math.ceil(h) });
      else reportHeight();
    },
    jumpTo: function (target) {
      if (target && typeof target === 'object') post({ type: 'jump', target: target });
    }
  };

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(function () { reportHeight(); }).observe(root);
  }

  window.addEventListener('error', function (ev) {
    var err = document.createElement('div');
    err.className = 'folio-widget-err';
    err.textContent = 'Widget error: ' + (ev.message || 'Unknown error');
    root.appendChild(err);
    reportHeight();
  });

  function applyTheme(vars, theme) {
    if (theme) document.documentElement.setAttribute('data-theme', theme);
    if (!vars || typeof vars !== 'object') return;
    var style = document.documentElement.style;
    var keys = Object.keys(vars);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.startsWith('--') && typeof vars[k] === 'string') style.setProperty(k, vars[k]);
    }
  }

  function mountHtml(html) {
    root.innerHTML = '';
    var tpl = document.createElement('template');
    tpl.innerHTML = String(html || '');
    var scripts = [];
    var rawScripts = tpl.content.querySelectorAll('script');
    for (var i = 0; i < rawScripts.length; i++) {
      var s = rawScripts[i];
      if (!s.src) scripts.push(s.textContent || '');
      s.remove();
    }
    root.appendChild(tpl.content);
    for (var j = 0; j < scripts.length; j++) {
      var exec = document.createElement('script');
      exec.textContent = scripts[j];
      root.appendChild(exec);
    }
    renderMathInElement(root);
    reportHeight();
    setTimeout(reportHeight, 60);
  }

  window.addEventListener('message', function (ev) {
    if (window.origin !== 'null' || window.top === window || ev.source !== window.parent) return
    var data = ev.data;
    if (!data || data.channel !== 'folio-widget') return;
    if (data.type === 'theme') {
      applyTheme(data.themeVars, data.theme);
      return;
    }
    if (data.type === 'render') {
      currentId = typeof data.widgetId === 'string' ? data.widgetId : '';
      applyTheme(data.themeVars, data.theme);
      mountHtml(data.html);
    }
  });

  post({ type: 'ready' });
})();
</script>
</body>
</html>`

export function serveWidgetSandbox(res: ServerResponse, head: boolean): void {
  const buf = Buffer.from(WIDGET_SANDBOX_HTML, 'utf8')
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

export async function serveSandboxKatexAsset(res: ServerResponse, subPath: string, head: boolean): Promise<boolean> {
  const dist = resolveKatexDist()
  if (dist === null) return false
  const clean = subPath.replace(/^\/+/, '')
  const isRootAsset = clean === 'katex.min.js' || clean === 'katex.min.css'
  const isFontAsset = /^fonts\/[A-Za-z0-9._-]+\.(?:woff2|woff|ttf)$/.test(clean)
  if (!isRootAsset && !isFontAsset) return false

  const filePath = path.join(dist, clean)
  const ext = path.extname(filePath).toLowerCase()
  const contentType = KATEX_CONTENT_TYPES[ext]
  if (contentType === undefined) return false

  const info = await stat(filePath).catch(() => undefined)
  if (info === undefined || !info.isFile()) return false

  res.writeHead(200, {
    'Content-Type': contentType,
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
